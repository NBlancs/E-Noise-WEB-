// Defense fixes (migration 019 and the account changes):
// - one email can hold an admin account AND a client account, each with its
//   own password; nothing done on one touches the other
// - changing a password needs the current password and an emailed code;
//   it signs out every other session
// - email links point at the new website addresses
// - confirmation_seconds is at least 1 (API and database)
// - the incident export has peak_db, top_class, filter_reason; JSON has numbers
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import jwt from "jsonwebtoken";
import { api, pool, query, resetDatabase, closeDatabase, createAdmin, createTable, bearer, testOutbox } from "./helpers.js";
import { createVerifiedAdmin } from "../scripts/create-admin.js";

before(resetDatabase);
after(closeDatabase);

const linkFrom = mail => /(https?:\/\/\S+token=[a-f0-9]+)/.exec(mail.text)[1];
const tokenFrom = mail => /token=([a-f0-9]+)/.exec(mail.text)[1];

const codeFrom = mail => /\b(\d{6})\b/.exec(mail.text)[1];

const EMAIL = "both.roles@example.test";
const ADMIN_PW = "Admin-pass-111";
const CLIENT_PW = "Client-pass-222";

async function registerBoth() {
  testOutbox.length = 0;
  assert.equal((await api().post("/api/auth/register").send({ full_name: "Both Roles", email: EMAIL, password: ADMIN_PW, invite_code: "letmein-test" })).status, 201);
  const adminMail = testOutbox.at(-1);
  assert.equal((await api().post("/api/client/register").send({ full_name: "Both Roles", email: EMAIL, consent: true })).status, 201);
  const clientMail = testOutbox.at(-1);
  return { adminMail, clientMail };
}

test("one email: admin and client accounts are separate, and each email link goes to the right page", async () => {
  const { adminMail, clientMail } = await registerBoth();
  assert.match(linkFrom(adminMail), /^http:\/\/localhost:5173\/admin\/verify-email\?token=/, "admin link -> /admin/verify-email");
  assert.match(linkFrom(clientMail), /^http:\/\/localhost:5173\/client\/set-password\?token=/, "client link -> /client/set-password");

  // Verification tokens are scoped to their own account type.
  const adminToken = tokenFrom(adminMail);
  const clientToken = tokenFrom(clientMail);
  assert.equal((await api().post("/api/client/set-password").send({ token: adminToken, password: CLIENT_PW })).status, 404, "an admin token can't set a client password");
  assert.equal((await api().get(`/api/auth/verify-email?token=${clientToken}`)).status, 404, "a client token can't verify an admin");

  // Verifying the admin doesn't verify the client, and the reverse.
  assert.equal((await api().get(`/api/auth/verify-email?token=${adminToken}`)).status, 200);
  const occ = (await query("SELECT email_verified FROM occupants WHERE email = $1", [EMAIL])).rows[0];
  assert.equal(occ.email_verified, false, "the client account is still unverified");
  assert.equal((await api().post("/api/client/set-password").send({ token: clientToken, password: CLIENT_PW })).status, 200);

  // Each login only takes its own password, and the role comes from the account.
  const admin = await api().post("/api/auth/login").send({ email: EMAIL, password: ADMIN_PW });
  const client = await api().post("/api/client/login").send({ email: EMAIL, password: CLIENT_PW });
  assert.equal(admin.status, 200);
  assert.equal(client.status, 200);
  assert.equal(jwt.decode(admin.body.token).role, "admin");
  assert.equal(jwt.decode(client.body.token).role, "client");
  assert.equal((await api().post("/api/auth/login").send({ email: EMAIL, password: CLIENT_PW })).status, 401);
  assert.equal((await api().post("/api/client/login").send({ email: EMAIL, password: ADMIN_PW })).status, 401);

  // Admin routes reject the client token and client routes reject the admin token.
  assert.equal((await api().get("/api/tables").set(bearer(client.body.token))).status, 403);
  assert.equal((await api().get("/api/client/profile").set(bearer(admin.body.token))).status, 403);
  assert.equal((await api().get("/api/auth/me").set(bearer(admin.body.token))).status, 200);
  assert.equal((await api().get("/api/client/profile").set(bearer(client.body.token))).status, 200);
});

test("admin registration still needs the invite code, even for an email that has a client account", async () => {
  const res = await api().post("/api/auth/register").send({ full_name: "X", email: "client.only@example.test", password: "Password123", invite_code: "wrong" });
  assert.equal(res.status, 403);
});

test("npm run admin:create accepts an email that already has a client account, and leaves the client alone", async () => {
  await api().post("/api/client/register").send({ full_name: "Staff Member", email: "staff@example.test", consent: true });
  const before = (await query("SELECT password_hash, email_verified FROM occupants WHERE email = 'staff@example.test'")).rows[0];
  const client = await pool.connect();
  try {
    const result = await createVerifiedAdmin(client, { fullName: "Staff Member", email: "staff@example.test", password: "Staff-admin-1" });
    assert.equal(result.action, "created");
  } finally {
    client.release();
  }
  const after = (await query("SELECT password_hash, email_verified FROM occupants WHERE email = 'staff@example.test'")).rows[0];
  assert.deepEqual(after, before);
  assert.equal((await api().post("/api/auth/login").send({ email: "staff@example.test", password: "Staff-admin-1" })).status, 200);
});

test("changing the ADMIN password: emailed code, other sessions signed out, this one continues, client account untouched", async () => {
  const first = (await api().post("/api/auth/login").send({ email: EMAIL, password: ADMIN_PW })).body.token;
  const second = (await api().post("/api/auth/login").send({ email: EMAIL, password: ADMIN_PW })).body.token;

  const wrong = await api().post("/api/auth/change-password/code").set(bearer(first)).send({ current_password: "nope-nope", new_password: "Admin-pass-333" });
  assert.equal(wrong.status, 400);
  const short = await api().post("/api/auth/change-password/code").set(bearer(first)).send({ current_password: ADMIN_PW, new_password: "short" });
  assert.equal(short.status, 400, "same rules as registration (8+ characters)");

  const mailsBefore = testOutbox.length;
  assert.equal((await api().post("/api/auth/change-password/code").set(bearer(first)).send({ current_password: ADMIN_PW, new_password: "Admin-pass-333" })).status, 200);
  assert.equal(testOutbox.length, mailsBefore + 1, "the code is emailed");
  const code = codeFrom(testOutbox.at(-1));
  const ok = await api().post("/api/auth/change-password").set(bearer(first)).send({ current_password: ADMIN_PW, new_password: "Admin-pass-333", code });
  assert.equal(ok.status, 200);
  assert.ok(ok.body.token, "a fresh token for this session");
  assert.equal((await api().get("/api/auth/me").set(bearer(second))).status, 401, "the other session is signed out");
  assert.equal((await api().get("/api/auth/me").set(bearer(ok.body.token))).status, 200);
  assert.equal((await api().post("/api/auth/login").send({ email: EMAIL, password: ADMIN_PW })).status, 401, "old password gone");
  assert.equal((await api().post("/api/auth/login").send({ email: EMAIL, password: "Admin-pass-333" })).status, 200);
  assert.equal((await api().post("/api/client/login").send({ email: EMAIL, password: CLIENT_PW })).status, 200, "the client password did not change");
});

test("changing the CLIENT password: emailed code, other sessions signed out, admin account untouched", async () => {
  const first = (await api().post("/api/client/login").send({ email: EMAIL, password: CLIENT_PW })).body.token;
  const second = (await api().post("/api/client/login").send({ email: EMAIL, password: CLIENT_PW })).body.token;

  assert.equal((await api().post("/api/client/change-password/code").set(bearer(first)).send({ current_password: "nope-nope", new_password: "Client-pass-444" })).status, 400);
  assert.equal((await api().post("/api/client/change-password/code").set(bearer(first)).send({ current_password: CLIENT_PW, new_password: "x".repeat(73) })).status, 400, "72-byte limit");
  assert.equal((await api().post("/api/client/change-password/code").set(bearer(first)).send({ current_password: CLIENT_PW, new_password: "Client-pass-444" })).status, 200);
  const code = codeFrom(testOutbox.at(-1));
  const ok = await api().post("/api/client/change-password").set(bearer(first)).send({ current_password: CLIENT_PW, new_password: "Client-pass-444", code });
  assert.equal(ok.status, 200);
  assert.equal((await api().get("/api/client/profile").set(bearer(second))).status, 401, "the other session is signed out");
  assert.equal((await api().get("/api/client/profile").set(bearer(ok.body.token))).status, 200);
  assert.equal((await api().post("/api/client/login").send({ email: EMAIL, password: "Client-pass-444" })).status, 200);
  assert.equal((await api().post("/api/auth/login").send({ email: EMAIL, password: "Admin-pass-333" })).status, 200, "the admin password did not change");
});

test("both change-password endpoints are rate limited", async () => {
  const admin = await createAdmin();
  const res = await api().post("/api/auth/change-password").set(bearer(admin.token)).send({ current_password: "x", new_password: "Password999" });
  assert.ok(res.headers["ratelimit-policy"], "admin endpoint has a limiter");
  const login = (await api().post("/api/client/login").send({ email: EMAIL, password: "Client-pass-444" })).body.token;
  const res2 = await api().post("/api/client/change-password").set(bearer(login)).send({ current_password: "x", new_password: "Password999" });
  assert.ok(res2.headers["ratelimit-policy"], "client endpoint has a limiter");
});

test("client tokens issued before migration 019 (no tv claim) still work", async () => {
  const id = (await query("SELECT id FROM occupants WHERE email = $1", [EMAIL])).rows[0].id;
  await query("UPDATE occupants SET token_version = 0 WHERE id = $1", [id]);
  const legacy = jwt.sign({ sub: id, role: "client" }, process.env.JWT_SECRET, { algorithm: "HS256", expiresIn: "1h" });
  assert.equal((await api().get("/api/client/profile").set(bearer(legacy))).status, 200);
});

test("confirmation time must be at least 1 s: tables API, thresholds API and the database", async () => {
  const auth = bearer((await createAdmin()).token);
  const table = await createTable();
  assert.equal((await api().put(`/api/thresholds/${table.id}`).set(auth).send({ confirmation_seconds: 0 })).status, 400);
  assert.equal((await api().put(`/api/tables/${table.id}`).set(auth).send({ confirmation_seconds: 0 })).status, 400);
  assert.equal((await api().put(`/api/thresholds/${table.id}`).set(auth).send({ confirmation_seconds: 1 })).status, 200);
  await assert.rejects(query("UPDATE tables SET confirmation_seconds = 0 WHERE id = $1", [table.id]), /tables_confirmation_min/);
});

test("migration 019 runs on a database that already has rows, and changes none of them", async () => {
  // A row with confirmation_seconds = 0 made before 019 existed.
  await query("ALTER TABLE tables DROP CONSTRAINT tables_confirmation_min");
  const old = await createTable({ confirmation_seconds: 0 });
  const sql = fs.readFileSync(new URL("../db/migrations/019_defense_fixes.sql", import.meta.url), "utf8");
  await query(sql); // runs again: every statement is safe to repeat
  const row = (await query("SELECT confirmation_seconds FROM tables WHERE id = $1", [old.id])).rows[0];
  assert.equal(row.confirmation_seconds, 0, "the existing row is left exactly as it was (NOT VALID)");
  const { rows } = await query("SELECT convalidated FROM pg_constraint WHERE conname = 'tables_confirmation_min'");
  assert.equal(rows[0].convalidated, false);
  const cols = (await query("SELECT column_name FROM information_schema.columns WHERE table_name IN ('sensor_status', 'occupants') AND column_name IN ('label_incident_id', 'label_until', 'token_version')")).rows.map(r => r.column_name).sort();
  assert.deepEqual(cols, ["label_incident_id", "label_until", "token_version"]);
  await query("DELETE FROM tables WHERE id = $1", [old.id]);
});

test("incident export: peak_db, top_class and filter_reason included; JSON numbers are numbers", async () => {
  const auth = bearer((await createAdmin()).token);
  const table = await createTable();
  await query(
    `INSERT INTO incidents (table_id, category, db_level, peak_db, confidence, top_class, filter_reason, status, occurred_at, duration_seconds)
     VALUES ($1, 'Impact Noise', 81.5, 81.5, 0.85, 'Hammer', 'non_violation_category', 'IGNORED', NOW(), 10)`,
    [table.id]
  );
  const csv = await api().get(`/api/export/incidents?table_id=${table.id}`).set(auth);
  assert.equal(csv.status, 200);
  const [header, line] = csv.text.split("\r\n");
  assert.ok(header.includes("peak_db") && header.includes("top_class") && header.includes("filter_reason"));
  assert.ok(line.includes("Hammer") && line.includes("non_violation_category"));

  const json = await api().get(`/api/export/incidents?table_id=${table.id}&format=json`).set(auth);
  const [row] = JSON.parse(json.text);
  assert.equal(row.peak_db, 81.5);
  assert.equal(row.db_level, 81.5);
  assert.equal(row.confidence, 0.85);
  assert.equal(row.top_class, "Hammer");

  const readings = await api().get(`/api/export/readings?table_id=${table.id}&format=json`).set(auth);
  assert.equal(readings.status, 200, "readings export has JSON too");
  assert.ok(Array.isArray(JSON.parse(readings.text)));
});
