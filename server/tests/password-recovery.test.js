// "Forgot password" reset links and the emailed code for changing a
// password (migration 023), for admins and clients.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { api, query, resetDatabase, closeDatabase, createAdmin, createOccupant, bearer, testOutbox } from "./helpers.js";

before(resetDatabase);
after(closeDatabase);

const tokenFrom = mail => /reset-password\?token=([a-f0-9]+)/.exec(mail.text)[1];
const codeFrom = mail => /\b(\d{6})\b/.exec(mail.text)[1];
const mailsTo = email => testOutbox.filter(m => m.to === email);

async function client(password = "Client-pass-1") {
  const n = Math.random().toString(36).slice(2, 8);
  const o = await createOccupant({ email: `c-${n}@example.test`, password });
  return { ...o, password };
}

test("client forgot password: a reset link works once and signs out every session", async () => {
  const c = await client();
  const res = await api().post("/api/client/forgot-password").send({ email: c.email.toUpperCase() });
  assert.equal(res.status, 200);
  const mail = mailsTo(c.email).at(-1);
  assert.ok(mail, "a reset email is sent");
  assert.match(mail.text, /http:\/\/localhost:5173\/client\/reset-password\?token=/);
  const token = tokenFrom(mail);

  const stored = (await query("SELECT password_reset_token_hash FROM occupants WHERE id = $1", [c.id])).rows[0];
  assert.notEqual(stored.password_reset_token_hash, token, "only a hash of the token is stored");

  assert.equal((await api().get("/api/client/reset-password").query({ token })).status, 200, "the page can check the link");
  assert.equal((await api().post("/api/client/reset-password").send({ token, password: "short" })).status, 400);
  const ok = await api().post("/api/client/reset-password").send({ token, password: "Brand-new-pass" });
  assert.equal(ok.status, 200);

  assert.equal((await api().get("/api/client/profile").set(bearer(c.token))).status, 401, "old sessions are signed out");
  assert.equal((await api().post("/api/client/login").send({ email: c.email, password: c.password })).status, 401);
  assert.equal((await api().post("/api/client/login").send({ email: c.email, password: "Brand-new-pass" })).status, 200);
  assert.equal((await api().post("/api/client/reset-password").send({ token, password: "Another-pass-9" })).status, 404, "the link works once");
});

test("forgot password gives the same answer for unknown, unfinished and real accounts", async () => {
  const c = await client();
  const pending = await createOccupant({ email: "pending@example.test" });
  const before = testOutbox.length;
  const answers = [];
  for (const email of ["nobody@example.test", pending.email, "not-an-email"]) {
    const res = await api().post("/api/client/forgot-password").send({ email });
    assert.equal(res.status, 200);
    answers.push(res.body.message);
  }
  assert.equal(testOutbox.length, before, "no email for unknown or unfinished accounts (they use the setup email)");
  answers.push((await api().post("/api/client/forgot-password").send({ email: c.email })).body.message);
  assert.equal(new Set(answers).size, 1);
});

test("an expired or unknown reset link is refused", async () => {
  const c = await client();
  await api().post("/api/client/forgot-password").send({ email: c.email });
  const token = tokenFrom(mailsTo(c.email).at(-1));
  await query("UPDATE occupants SET password_reset_expires_at = NOW() - INTERVAL '1 minute' WHERE id = $1", [c.id]);
  assert.equal((await api().get("/api/client/reset-password").query({ token })).status, 410);
  assert.equal((await api().post("/api/client/reset-password").send({ token, password: "Brand-new-pass" })).status, 410);
  assert.equal((await api().post("/api/client/reset-password").send({ token: "abc123", password: "Brand-new-pass" })).status, 404);
});

test("admin forgot password: link goes to the admin page; disabled admins get nothing; client accounts are separate", async () => {
  const admin = await createAdmin();
  assert.equal((await api().post("/api/auth/forgot-password").send({ email: admin.email })).status, 200);
  const mail = mailsTo(admin.email).at(-1);
  assert.match(mail.text, /http:\/\/localhost:5173\/admin\/reset-password\?token=/);
  const token = tokenFrom(mail);
  assert.equal((await api().post("/api/client/reset-password").send({ token, password: "Brand-new-pass" })).status, 404, "an admin link can't reset a client");
  assert.equal((await api().post("/api/auth/reset-password").send({ token, password: "Brand-new-pass" })).status, 200);
  assert.equal((await api().post("/api/auth/login").send({ email: admin.email, password: "Brand-new-pass" })).status, 200);

  const disabled = await createAdmin({ status: "DISABLED" });
  const before = testOutbox.length;
  await api().post("/api/auth/forgot-password").send({ email: disabled.email });
  assert.equal(testOutbox.length, before);
});

test("change password needs the emailed code; a wrong code is refused and 5 wrong codes lock it", async () => {
  const c = await client();
  const body = { current_password: c.password, new_password: "Changed-pass-1" };
  assert.equal((await api().post("/api/client/change-password").set(bearer(c.token)).send(body)).status, 400, "no code yet");

  const sent = await api().post("/api/client/change-password/code").set(bearer(c.token)).send(body);
  assert.equal(sent.status, 200);
  assert.equal(sent.body.expires_in_minutes, 10);
  const code = codeFrom(mailsTo(c.email).at(-1));
  const wrong = String((Number(code) + 1) % 1_000_000).padStart(6, "0");

  const bad = await api().post("/api/client/change-password").set(bearer(c.token)).send({ ...body, code: wrong });
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /not correct/);
  for (let i = 0; i < 4; i++) await api().post("/api/client/change-password").set(bearer(c.token)).send({ ...body, code: wrong });
  const locked = await api().post("/api/client/change-password").set(bearer(c.token)).send({ ...body, code });
  assert.equal(locked.status, 400, "after 5 wrong codes even the right one is refused");
  assert.match(locked.body.error, /Too many/);

  await api().post("/api/client/change-password/code").set(bearer(c.token)).send(body);
  const fresh = codeFrom(mailsTo(c.email).at(-1));
  const ok = await api().post("/api/client/change-password").set(bearer(c.token)).send({ ...body, code: fresh });
  assert.equal(ok.status, 200);
  assert.equal((await api().post("/api/client/login").send({ email: c.email, password: "Changed-pass-1" })).status, 200);
  const again = await api().post("/api/client/change-password").set(bearer(ok.body.token)).send({ current_password: "Changed-pass-1", new_password: "Changed-pass-2", code: fresh });
  assert.equal(again.status, 400, "a code works once");
});

test("a change code expires, and the wrong current password sends no code", async () => {
  const admin = await createAdmin();
  const before = testOutbox.length;
  assert.equal((await api().post("/api/auth/change-password/code").set(bearer(admin.token)).send({ current_password: "wrong-one" })).status, 400);
  assert.equal(testOutbox.length, before, "no code without the current password");

  await api().post("/api/auth/change-password/code").set(bearer(admin.token)).send({ current_password: admin.password });
  const code = codeFrom(testOutbox.at(-1));
  await query("UPDATE admins SET password_code_expires_at = NOW() - INTERVAL '1 second' WHERE id = $1", [admin.id]);
  const res = await api().post("/api/auth/change-password").set(bearer(admin.token)).send({ current_password: admin.password, new_password: "Changed-pass-1", code });
  assert.equal(res.status, 400);
  assert.match(res.body.error, /expired/);
});

test("password recovery endpoints are rate limited", async () => {
  for (const path of ["/api/auth/forgot-password", "/api/client/forgot-password", "/api/auth/reset-password", "/api/client/reset-password"]) {
    const res = await api().post(path).send({});
    assert.ok(res.headers["ratelimit-policy"], `${path} has a limiter`);
  }
});
