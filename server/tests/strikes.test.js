// Strikes and bans after violation gating: the 2-hour per-category strike
// cooldown (default active limit), optional daily strike cap
// (MAX_STRIKES_PER_DAY=0 by default), lifting a ban by recounting when an
// incident leaves CONFIRMED, and confirming a filtered incident (category required).
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { api, resetDatabase, closeDatabase, createAdmin, createTable, createOccupant, assign, bearer, query } from "./helpers.js";
import { env } from "../src/config/env.js";
import { updateAutomaticSoundLabel } from "../src/services/incidentsService.js";

let auth;
before(async () => {
  await resetDatabase();
  auth = bearer((await createAdmin()).token);
});
after(closeDatabase);
// Default limits: no cross-category daily cap (0) and 2 h per-category cooldown.
beforeEach(() => {
  env.maxStrikesPerDay = 0;
  env.strikeCooldownHours = 2;
});

const post = (tableId, extra = {}) =>
  api().post("/api/incidents").set(auth).send({ table_id: tableId, category: "Loud Conversation", db_level: 65, ...extra });
const put = (id, body) => api().put(`/api/incidents/${id}`).set(auth).send(body);
const occupantOf = async id => (await api().get(`/api/occupants/${id}`).set(auth)).body.occupant;
const violationsOf = async id => (await query("SELECT * FROM violations WHERE occupant_id = $1 ORDER BY id", [id])).rows;

// Moves everything about an occupant `hours` into the past (violations,
// ban dates, strike windows), as if that time had passed.
async function age(occupantId, hours) {
  const shift = `make_interval(secs => ${Number(hours) * 3600})`;
  await query(`UPDATE violations SET created_at = created_at - ${shift} WHERE occupant_id = $1`, [occupantId]);
  await query(
    `UPDATE occupants SET ban_started_at = ban_started_at - ${shift}, ban_until = ban_until - ${shift},
       strikes_since = strikes_since - ${shift}, ban_strikes_since = ban_strikes_since - ${shift} WHERE id = $1`,
    [occupantId]
  );
}

async function seated() {
  const table = await createTable();
  const o = await createOccupant({ email: `o${Date.now()}${Math.random()}@test.local`, password: "Password123" });
  await assign(o.id, table.id);
  return { table, o };
}

// Three strikes separated by >2 h -> banned.
async function banned() {
  const { table, o } = await seated();
  const ids = [];
  for (let i = 0; i < 3; i++) {
    if (i) await age(o.id, 3);
    ids.push((await post(table.id)).body.incident.id);
  }
  assert.equal((await occupantOf(o.id)).status, "BANNED");
  return { table, o, ids };
}

test("optional daily strike cap: when MAX_STRIKES_PER_DAY=1, a second confirmed incident within 24 h is not a strike", async () => {
  env.maxStrikesPerDay = 1;
  const { table, o } = await seated();
  await post(table.id, { category: "Music" });
  const second = await post(table.id, { category: "Loud Conversation" });
  assert.equal(second.status, 201);
  assert.equal(second.body.incident.status, "CONFIRMED", "still logged as a violation");
  assert.equal((await violationsOf(o.id)).length, 1, "but only one strike");
  assert.equal((await occupantOf(o.id)).strikes, 1);

  await age(o.id, 25);
  await post(table.id, { category: "Loud Conversation" });
  assert.equal((await violationsOf(o.id)).length, 2, "a day later it counts again");
});

test("optional daily strike cap is configurable", async () => {
  env.maxStrikesPerDay = 2;
  const { table, o } = await seated();
  await post(table.id, { category: "Music" });
  await post(table.id, { category: "Loud Conversation" });
  await post(table.id, { category: "Mobile Phone Noise" });
  assert.equal((await violationsOf(o.id)).length, 2);
});

test("both limits apply when daily cap is enabled: past the 2 h cooldown but within 24 h is blocked by daily cap", async () => {
  env.maxStrikesPerDay = 1;
  const { table, o } = await seated();
  await post(table.id, { category: "Music" });
  await age(o.id, 3);
  await post(table.id, { category: "Music" });
  assert.equal((await violationsOf(o.id)).length, 1, "cooldown passed, daily cap still blocks");
});

test("per-category strike cooldown: duplicate same-category within 2 h is not a strike, after 2 h it counts", async () => {
  const { table, o } = await seated();
  const first = await post(table.id, { category: "Music" });
  assert.equal(first.status, 201);
  assert.equal((await violationsOf(o.id)).length, 1);

  const dupImmediate = await post(table.id, { category: "Music" });
  assert.equal(dupImmediate.status, 201);
  assert.equal(dupImmediate.body.incident.status, "CONFIRMED", "still logged as a violation");
  assert.equal((await violationsOf(o.id)).length, 1, "duplicate within 2 h does not earn a strike");
  assert.equal((await occupantOf(o.id)).strikes, 1);

  await age(o.id, 1.5);
  await post(table.id, { category: "Music" });
  assert.equal((await violationsOf(o.id)).length, 1, "at 1.5 h it is still in cooldown");

  await age(o.id, 1);
  const afterCooldown = await post(table.id, { category: "Music" });
  assert.equal(afterCooldown.status, 201);
  assert.equal((await violationsOf(o.id)).length, 2, "after 2.5 h (>2 h) the repeat violation earns a strike");
  assert.equal((await occupantOf(o.id)).strikes, 2);
});

test("different violation categories within 2 h still earn strikes", async () => {
  const { table, o } = await seated();
  await post(table.id, { category: "Music" });
  assert.equal((await occupantOf(o.id)).strikes, 1);

  await post(table.id, { category: "Loud Conversation" });
  assert.equal((await occupantOf(o.id)).strikes, 2);

  await post(table.id, { category: "Mobile Phone Noise" });
  const occ = await occupantOf(o.id);
  assert.equal(occ.strikes, 3);
  assert.equal(occ.status, "BANNED");
});

test("late ML label changing a cooldown-blocked General Noise automatic incident to another category earns a strike", async () => {
  const { table, o } = await seated();
  const started1 = "2026-12-16T10:00:00.000Z";
  const started2 = "2026-12-16T10:05:00.000Z";

  const first = await post(table.id, { category: "General Noise" });
  await query("UPDATE incidents SET automatic_streak_started_at = $2 WHERE id = $1", [first.body.incident.id, started1]);
  assert.equal((await violationsOf(o.id)).length, 1);

  const second = await post(table.id, { category: "General Noise" });
  await query("UPDATE incidents SET automatic_streak_started_at = $2 WHERE id = $1", [second.body.incident.id, started2]);
  assert.equal((await violationsOf(o.id)).length, 1, "second General Noise within 2 h is initially blocked by cooldown");

  await updateAutomaticSoundLabel(second.body.incident.id, {
    category: "Loud Conversation",
    confidence: 0.85,
    top_class: "Speech"
  });
  assert.equal((await violationsOf(o.id)).length, 2, "reclassifying to Loud Conversation records the second strike");
  assert.equal((await occupantOf(o.id)).strikes, 2);
});

test("admin editing a cooldown-blocked CONFIRMED incident to another category earns a strike", async () => {
  const { table, o } = await seated();
  await post(table.id, { category: "Music" });
  const second = await post(table.id, { category: "Music" });
  assert.equal((await violationsOf(o.id)).length, 1, "duplicate Music within 2 h is initially blocked");

  const updated = await put(second.body.incident.id, { category: "Loud Conversation" });
  assert.equal(updated.status, 200, updated.body.error);
  assert.equal((await violationsOf(o.id)).length, 2, "changing category to Loud Conversation records the second strike");
  assert.equal((await occupantOf(o.id)).strikes, 2);
});

test("repeated same-category noise can't ban someone within minutes", async () => {
  const { table, o } = await seated();
  for (let i = 0; i < 6; i++) await post(table.id, { category: "Music" });
  const occ = await occupantOf(o.id);
  assert.equal(occ.status, "ACTIVE");
  assert.equal(occ.strikes, 1);
});

test("the cooldown is configurable", async () => {
  env.strikeCooldownHours = 0;
  const { table, o } = await seated();
  for (let i = 0; i < 3; i++) await post(table.id, { category: "Music" });
  assert.equal((await occupantOf(o.id)).status, "BANNED");
  assert.equal((await violationsOf(o.id)).length, 3);
});

test("dismissing one of the ban's strikes deletes it and lifts the ban by recount", async () => {
  const { o, ids } = await banned();
  const res = await put(ids[1], { status: "DISMISSED" });
  assert.equal(res.status, 200, res.body.error);
  assert.equal((await query("SELECT * FROM violations WHERE incident_id = $1", [ids[1]])).rows.length, 0);
  const occ = await occupantOf(o.id);
  assert.equal(occ.status, "ACTIVE", "2 strikes left: ban lifted");
  assert.equal(occ.strikes, 2, "the remaining strikes count again");
  assert.equal(occ.ban_until, null);
});

test("moving a strike to IGNORED also lifts the ban", async () => {
  const { o, ids } = await banned();
  assert.equal((await put(ids[0], { status: "IGNORED", filter_reason: "non_violation_category" })).status, 200);
  assert.equal((await occupantOf(o.id)).status, "ACTIVE");
});

test("a strike from an earlier ban period doesn't lift the current ban", async () => {
  const first = await banned();
  // The first ban ran out a while ago.
  await age(first.o.id, 9 * 24);
  assert.equal((await occupantOf(first.o.id)).status, "ACTIVE");
  await assign(first.o.id, first.table.id).catch(() => {});
  const newer = [];
  for (let day = 0; day < 3; day++) {
    if (day) await age(first.o.id, 25);
    newer.push((await post(first.table.id)).body.incident.id);
  }
  assert.equal((await occupantOf(first.o.id)).status, "BANNED", "second ban");

  await put(first.ids[0], { status: "DISMISSED" });
  assert.equal((await occupantOf(first.o.id)).status, "BANNED", "an old-period strike doesn't change this ban");

  await put(newer[2], { status: "DISMISSED" });
  const occ = await occupantOf(first.o.id);
  assert.equal(occ.status, "ACTIVE", "one of this ban's strikes removed: lifted");
  assert.equal(occ.strikes, 2);
});

test("strikes only count the 30-day window", async () => {
  const { table, o } = await seated();
  await post(table.id);
  await age(o.id, 31 * 24);
  assert.equal((await occupantOf(o.id)).strikes, 0, "a 31-day-old violation is no longer a strike");
  await post(table.id);
  assert.equal((await occupantOf(o.id)).strikes, 1);
});

test("confirming a filtered incident needs a violation category, then creates the strike", async () => {
  const { table, o } = await seated();
  const filtered = (await post(table.id, { category: null, status: "UNVERIFIED", filter_reason: "no_classification" })).body.incident;
  assert.equal((await violationsOf(o.id)).length, 0, "filtered incidents are never strikes");

  const noCategory = await put(filtered.id, { status: "CONFIRMED" });
  assert.equal(noCategory.status, 400);
  assert.match(noCategory.body.error, /Choose a category/);

  const wrongCategory = await put(filtered.id, { status: "CONFIRMED", category: "Unclassified" });
  assert.equal(wrongCategory.status, 400);
  assert.match(wrongCategory.body.error, /Loud Conversation, Mobile Phone Noise, Music/);

  const ok = await put(filtered.id, { status: "CONFIRMED", category: "Music" });
  assert.equal(ok.status, 200, ok.body.error);
  assert.equal(ok.body.incident.status, "CONFIRMED");
  assert.equal(ok.body.incident.category, "Music");
  assert.equal((await violationsOf(o.id)).length, 1);
});

test("a new CONFIRMED incident accepts General Noise and rejects an undefined category", async () => {
  const { table } = await seated();
  const res = await post(table.id, { category: "General Noise" });
  assert.equal(res.status, 201, res.body.error);
  assert.equal((await post(table.id, { category: "Unclassified" })).status, 400);
  const ignored = await post(table.id, { category: "Impact Noise", status: "IGNORED" });
  assert.equal(ignored.status, 201, "impact noise can still be logged for review");
});

test("editing notes on an old CONFIRMED row still works", async () => {
  const { table } = await seated();
  const { rows } = await query(
    "INSERT INTO incidents (table_id, category, db_level, status, occurred_at) VALUES ($1, 'Impact Noise', 66, 'CONFIRMED', NOW()) RETURNING id",
    [table.id]
  );
  const res = await put(rows[0].id, { notes: "legacy row" });
  assert.equal(res.status, 200, res.body.error);
});

test("deleting one of the ban's incidents also lifts the ban by recount", async () => {
  const { o, ids } = await banned();
  assert.equal((await api().delete(`/api/incidents/${ids[2]}`).set(auth)).status, 204);
  const occ = await occupantOf(o.id);
  assert.equal(occ.status, "ACTIVE");
  assert.equal(occ.strikes, 2);
});
