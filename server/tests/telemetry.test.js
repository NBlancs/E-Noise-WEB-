// MQTT payload parsing and the confirmation engine: an incident is recorded
// from the dB level + confirmation time alone; labels only decide the strike (no
// broker needed: the service functions are called directly and MQTT
// publishing is a no-op). Time is passed in explicitly ({ now }), so the
// tests simulate seconds without sleeping.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { resetDatabase, closeDatabase, createTable, createOccupant, query } from "./helpers.js";
import { startFakeMl, fakeWav } from "./fake-ml.js";
import { parseTelemetry, parseStatus, nodeIdFromTopic, isLikelyWav, buildLedPayload } from "../src/mqtt/topics.js";
import { ingestTelemetry, ingestStatus, ingestAudioClip } from "../src/services/telemetryService.js";
import { appendStreakLabel, markStaleOffline } from "../src/models/sensorStatusModel.js";
import { serializeTable } from "../src/services/tablesService.js";
import { computeLedCounts } from "../src/utils/ledLogic.js";
import { env } from "../src/config/env.js";
import { checkMlHealth, resetMlHealth } from "../src/services/mlClient.js";
import { runInNodeQueue } from "../src/services/nodeQueue.js";

let fakeMl;
const DEAD_ML = "http://127.0.0.1:9";
before(async () => {
  await resetDatabase();
  fakeMl = await startFakeMl();
});
after(async () => {
  await fakeMl.close();
  await closeDatabase();
});
// Default: ML service down, so the engine never waits for a label.
beforeEach(() => {
  env.mlServiceUrl = DEAD_ML;
  resetMlHealth();
});

const T0 = Date.now() - 60 * 60 * 1000; // an hour ago, so simulated time never runs into the future
const at = seconds => new Date(T0 + seconds * 1000);
let nodeCounter = 0;

async function setup({ confirmation_seconds = 10, occupant = true, status } = {}) {
  const node = `NODE-E${++nodeCounter}`;
  const table = await createTable({ sensor_node_id: node, confirmation_seconds });
  if (status) await query("UPDATE tables SET status = $2 WHERE id = $1", [table.id, status]);
  let o = null;
  if (occupant) {
    o = await createOccupant();
    await query("INSERT INTO table_assignments (table_id, occupant_id, assigned_at) VALUES ($1, $2, $3)", [table.id, o.id, at(-3600)]);
  }
  // reading(seconds, db): one telemetry message at simulated time T0 + seconds.
  const reading = (seconds, db) => ingestTelemetry(node, { db_level: db }, { now: at(seconds) });
  const label = (seconds, category, confidence = 0.9, top_class = null) =>
    appendStreakLabel(table.id, { category, confidence, top_class, at: at(seconds).toISOString() });
  return { node, table, occupant: o, reading, label };
}

const status = async tableId => (await query("SELECT * FROM sensor_status WHERE table_id = $1", [tableId])).rows[0];
const incidents = async tableId => (await query("SELECT * FROM incidents WHERE table_id = $1 ORDER BY id", [tableId])).rows;
const violations = async tableId => (await query("SELECT * FROM violations WHERE table_id = $1", [tableId])).rows;

// Loud readings every second from `from` to `to` (inclusive).
async function loud(reading, from, to, db = 70) {
  for (let s = from; s <= to; s++) await reading(s, db);
}

test("parseTelemetry accepts good payloads and rejects bad ones", () => {
  assert.deepEqual(parseTelemetry(Buffer.from('{"db_level":62.4}')), { db_level: 62.4, classification: null, confidence: null, timestamp: null, fw: null });
  assert.ok(parseTelemetry(Buffer.from("not json")).error);
  assert.ok(parseTelemetry(Buffer.from("null")).error);
  assert.ok(parseTelemetry(Buffer.from('{"db_level":"loud"}')).error);
  assert.ok(parseTelemetry(Buffer.from('{"db_level":999}')).error);
  const odd = parseTelemetry(Buffer.from('{"db_level":50,"classification":"Shouting","confidence":5,"timestamp":"1999-01-01T00:00:00Z"}'));
  assert.equal(odd.classification, null, "unknown categories are dropped");
  assert.equal(odd.confidence, null, "out-of-range confidence is dropped");
  assert.equal(odd.timestamp, null, "clearly wrong device clocks are ignored");
  assert.equal(parseTelemetry(Buffer.from('{"db_level":50,"classification":"Music"}')).classification, "Music");
  assert.deepEqual(parseStatus(Buffer.from('{"online":true}')), { online: true });
  assert.ok(parseStatus(Buffer.from("")).error);
  assert.equal(nodeIdFromTopic("enoise/NODE-001/telemetry"), "NODE-001");
  assert.equal(nodeIdFromTopic("other/NODE-001/telemetry"), null);
  assert.equal(isLikelyWav(Buffer.from("hello")), false);
});

test("LED counts follow the thresholds (provisional band edges)", () => {
  const t = { warning_threshold: 68, critical_threshold: 75 };
  const green = db => computeLedCounts(db, t).green;
  assert.deepEqual([40, 50, 53.6, 57.2, 60, 60.8, 64.4, 67.9].map(green), [1, 1, 2, 3, 3, 4, 5, 5]);
  assert.deepEqual(computeLedCounts(68, t), { green: 5, yellow: 1, red: 0 });
  assert.deepEqual(computeLedCounts(74.9, t), { green: 5, yellow: 3, red: 0 });
  assert.deepEqual(computeLedCounts(75, t), { green: 5, yellow: 3, red: 1 });
  assert.deepEqual(computeLedCounts(80, t), { green: 5, yellow: 3, red: 2 });
  // Low warning threshold: the floor moves down to keep a 10 dB green range.
  assert.equal(computeLedCounts(40, { warning_threshold: 50, critical_threshold: 60 }).green, 1);
  assert.equal(computeLedCounts(49, { warning_threshold: 50, critical_threshold: 60 }).green, 5);
});

test("a violation label + sustained time -> CONFIRMED, critical bulb, strike, peak stored", async () => {
  const { table, occupant, reading, label } = await setup();
  await reading(0, 65);
  let s = await status(table.id);
  assert.ok(s.monitoring_since, "streak started");
  assert.equal(s.led_critical, false, "not confirmed on the first loud reading");
  await label(1, "Loud Conversation", 0.85, "Speech");
  await reading(1, 72);
  await loud(reading, 2, 9, 66);
  assert.equal((await incidents(table.id)).length, 0, "still inside the window");

  await reading(10, 67);
  s = await status(table.id);
  assert.equal(s.led_critical, true);
  const rows = await incidents(table.id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, "CONFIRMED");
  assert.equal(rows[0].category, "Loud Conversation");
  assert.equal(rows[0].top_class, "Speech");
  assert.equal(Number(rows[0].confidence), 0.85);
  assert.equal(Number(rows[0].peak_db), 72, "the loudest reading, not the last one");
  assert.equal(Number(rows[0].db_level), 72);
  assert.equal(rows[0].bulb_triggered, true);
  assert.equal(rows[0].filter_reason, null);
  assert.equal(rows[0].occupant_id, occupant.id);
  assert.equal(new Date(rows[0].occurred_at).getTime(), at(0).getTime(), "occurred_at is the streak start");
  assert.equal((await violations(table.id)).length, 1);

  await reading(11, 68);
  assert.equal((await incidents(table.id)).length, 1, "same streak doesn't create a second incident");

  await loud(reading, 12, 15, 40);
  s = await status(table.id);
  assert.equal(s.led_critical, false, "bulb off once the streak ends");
  assert.equal(s.monitoring_since, null);
  assert.ok(new Date(s.cooldown_until) > at(15), "cooldown set after a decided streak");
});

test("IGNORED never lights the bulb or creates a strike", async () => {
  const { table, reading, label } = await setup();
  await reading(0, 75);
  await label(1, "Impact Noise", 0.9, "Door");
  await label(2, "Ambient Baseline", 0.8, "Typing");
  await label(3, "Loud Conversation", 0.95, "Speech");
  let lit = false;
  for (let s = 1; s <= 14; s++) {
    await reading(s, 75);
    if ((await status(table.id)).led_critical) lit = true;
  }
  assert.equal(lit, false, "critical bulb never lit");
  const rows = await incidents(table.id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, "IGNORED");
  assert.equal(rows[0].filter_reason, "non_violation_category");
  assert.equal(rows[0].category, "Impact Noise");
  assert.equal(rows[0].top_class, "Door");
  assert.equal(rows[0].bulb_triggered, false);
  assert.equal((await violations(table.id)).length, 0, "no strike");
});

test("no label while the ML service is down -> UNVERIFIED at the sustained time, no waiting", async () => {
  const { table, reading } = await setup();
  await loud(reading, 0, 10);
  const rows = await incidents(table.id);
  assert.equal(rows.length, 1, "decided at 10 s without waiting for a label");
  assert.equal(rows[0].status, "UNVERIFIED");
  assert.equal(rows[0].filter_reason, "no_classification");
  assert.equal(rows[0].category, null);
  assert.equal(rows[0].bulb_triggered, false);
  assert.equal((await status(table.id)).led_critical, false);
  assert.equal((await violations(table.id)).length, 0);
});

test("only low-confidence labels -> UNVERIFIED (low_confidence)", async () => {
  const { table, reading, label } = await setup();
  await reading(0, 70);
  await label(1, "Loud Conversation", 0.3, "Speech");
  await loud(reading, 1, 10);
  const [row] = await incidents(table.id);
  assert.equal(row.status, "UNVERIFIED");
  assert.equal(row.filter_reason, "low_confidence");
  assert.equal(row.top_class, "Speech");
});

test("a short spike is dropped with no incident", async () => {
  const { table, reading } = await setup();
  await reading(0, 70);
  await loud(reading, 1, 4, 45);
  assert.equal((await status(table.id)).monitoring_since, null);
  assert.equal((await incidents(table.id)).length, 0);
});

test("dip tolerance: a dip of up to 2 s keeps the streak, a longer one ends it", async () => {
  const short = await setup();
  await loud(short.reading, 0, 4);
  await short.reading(5, 45); // 1 s dip
  await short.reading(6, 45); // 2 s dip
  await loud(short.reading, 7, 10);
  assert.equal((await incidents(short.table.id)).length, 1, "the 2 s dip did not restart the 10 s count");
  assert.equal(new Date((await incidents(short.table.id))[0].occurred_at).getTime(), at(0).getTime());

  const long = await setup();
  await loud(long.reading, 0, 4);
  await loud(long.reading, 5, 7, 45); // 3 s dip: streak over
  assert.equal((await status(long.table.id)).monitoring_since, null);
  await loud(long.reading, 8, 17);
  assert.equal((await incidents(long.table.id)).length, 0, "a new streak started at 8 s and has not reached 10 s");
  await long.reading(18, 70);
  assert.equal((await incidents(long.table.id)).length, 1);
  assert.equal(new Date((await incidents(long.table.id))[0].occurred_at).getTime(), at(8).getTime());
});

test("a reading gap discards the streak instead of confirming it late", async () => {
  const { table, reading, label } = await setup();
  await loud(reading, 0, 8);
  await label(5, "Loud Conversation", 0.9);
  // The node goes silent for 20 s and comes back loud.
  await reading(28, 70);
  assert.equal((await incidents(table.id)).length, 0, "no incident for the interrupted streak");
  const s = await status(table.id);
  assert.equal(new Date(s.monitoring_since).getTime(), at(28).getTime(), "a fresh streak started from now");
  assert.deepEqual(s.streak_labels, [], "old labels were dropped");
});

test("cooldown: no new streak for 120 s after a decided streak", async () => {
  const { table, reading } = await setup();
  await loud(reading, 0, 10); // UNVERIFIED at 10 s (ML down)
  await loud(reading, 11, 13, 40); // quiet: streak ends at 13 s, cooldown until 133 s
  assert.equal((await incidents(table.id)).length, 1);
  await loud(reading, 14, 40);
  assert.equal((await status(table.id)).monitoring_since, null, "loud readings during the cooldown start nothing");
  assert.equal((await incidents(table.id)).length, 1);
  for (let s = 41; s <= 132; s += 1) await reading(s, 40);
  await loud(reading, 133, 143);
  assert.equal((await incidents(table.id)).length, 2, "after the cooldown a new streak is decided again");
});

test("a phone label no longer shortens the time: an 8 s ring is no incident", async () => {
  const { table, reading, label } = await setup();
  await reading(0, 70);
  await label(1, "Mobile Phone Noise", 0.9, "Ringtone");
  await loud(reading, 1, 7);
  await loud(reading, 8, 11, 40); // the ring stopped after 8 s
  assert.equal((await incidents(table.id)).length, 0, "the full 10 s is needed, whatever the label");
  assert.equal((await violations(table.id)).length, 0);
});

test("a phone ring that lasts 10 s is recorded at 10 s and earns a strike", async () => {
  const { table, reading, label } = await setup();
  await reading(0, 70);
  await label(1, "Mobile Phone Noise", 0.9, "Ringtone");
  await loud(reading, 1, 9);
  assert.equal((await incidents(table.id)).length, 0);
  await reading(10, 70);
  const [row] = await incidents(table.id);
  assert.equal(row.status, "CONFIRMED");
  assert.equal(row.category, "Mobile Phone Noise");
  assert.equal(row.duration_seconds, 10);
  assert.equal((await violations(table.id)).length, 1);
});

test("with the ML service UP but no label yet, the incident is still recorded at exactly 10 s (UNVERIFIED)", async () => {
  env.mlServiceUrl = fakeMl.url;
  assert.equal(await checkMlHealth(), true);
  const { table, reading } = await setup();
  await loud(reading, 0, 9);
  assert.equal((await incidents(table.id)).length, 0);
  await reading(10, 70);
  const [row] = await incidents(table.id);
  assert.ok(row, "no 8 s wait for a label any more");
  assert.equal(row.status, "UNVERIFIED");
  assert.equal(row.filter_reason, "no_classification");
  assert.equal(row.bulb_triggered, false);
  const s = await status(table.id);
  assert.equal(s.label_incident_id, row.id, "the incident waits for a late label");
  assert.equal(s.label_until, null, "while the noise lasts");
});

test("a late Unclassified clip updates the reason and keeps the incident open for a speech label", async () => {
  env.mlServiceUrl = fakeMl.url;
  const { node, table, reading } = await setup();
  await loud(reading, 0, 10);
  const [initial] = await incidents(table.id);
  assert.equal(initial.filter_reason, "no_classification");

  fakeMl.setResponse(() => ({ category: "Unclassified", confidence: 0.3, top_class: "Speech" }));
  await ingestAudioClip(node, fakeWav(), { now: at(11) });
  const [unverified] = await incidents(table.id);
  assert.equal(unverified.status, "UNVERIFIED");
  assert.equal(unverified.filter_reason, "low_confidence");
  assert.equal(unverified.top_class, "Speech");
  assert.equal((await status(table.id)).label_incident_id, initial.id);
  assert.equal((await violations(table.id)).length, 0);

  fakeMl.setResponse(() => ({ category: "Loud Conversation", confidence: 0.9, top_class: "Speech" }));
  await loud(reading, 11, 20);
  await ingestAudioClip(node, fakeWav(), { now: at(21) });
  const [confirmed] = await incidents(table.id);
  assert.equal(confirmed.id, initial.id);
  assert.equal(confirmed.status, "CONFIRMED");
});

test("a late violation label while the noise is still going: CONFIRMED, strike, critical bulb", async () => {
  env.mlServiceUrl = fakeMl.url;
  fakeMl.setResponse(() => ({ category: "Loud Conversation", confidence: 0.9, top_class: "Speech" }));
  const { node, table, reading } = await setup();
  await loud(reading, 0, 10); // UNVERIFIED at 10 s
  assert.equal((await incidents(table.id))[0].status, "UNVERIFIED");
  await ingestAudioClip(node, fakeWav(), { now: at(11) }); // clip asked for at 10 s
  const [row] = await incidents(table.id);
  assert.equal(row.status, "CONFIRMED");
  assert.equal(row.category, "Loud Conversation");
  assert.equal(row.top_class, "Speech");
  assert.equal(row.filter_reason, null);
  assert.equal(row.bulb_triggered, true);
  assert.equal((await violations(table.id)).length, 1, "the strike is given");
  let s = await status(table.id);
  assert.equal(s.led_critical, true, "bulb on: the table is still loud");
  assert.equal(s.label_incident_id, null, "no longer waiting");
  await reading(12, 70);
  assert.equal((await status(table.id)).led_critical, true, "stays on while loud");
  await loud(reading, 13, 15, 40);
  s = await status(table.id);
  assert.equal(s.led_critical, false, "off when the noise ends");
  assert.equal((await incidents(table.id)).length, 1);
});

test("a late violation label after the noise ended (within 15 s): CONFIRMED and a strike, but no bulb", async () => {
  env.mlServiceUrl = fakeMl.url;
  fakeMl.setResponse(() => ({ category: "Music", confidence: 0.8, top_class: "Guitar" }));
  const { node, table, reading } = await setup();
  await loud(reading, 0, 10);
  await loud(reading, 11, 13, 40); // streak over at 13 s: labels accepted until 28 s
  const s = await status(table.id);
  assert.equal(s.monitoring_since, null);
  assert.equal(new Date(s.label_until).getTime(), at(28).getTime());
  await ingestAudioClip(node, fakeWav(), { now: at(15) });
  const [row] = await incidents(table.id);
  assert.equal(row.status, "CONFIRMED");
  assert.equal(row.category, "Music");
  assert.equal(row.bulb_triggered, false, "the noise was over, so the bulb was never lit");
  assert.equal((await status(table.id)).led_critical, false);
  assert.equal((await violations(table.id)).length, 1);
});

test("a late label more than 15 s after the noise ended is not applied", async () => {
  env.mlServiceUrl = fakeMl.url;
  fakeMl.setResponse(() => ({ category: "Loud Conversation", confidence: 0.9, top_class: "Speech" }));
  const { node, table, reading } = await setup();
  await loud(reading, 0, 10);
  await loud(reading, 11, 13, 40); // labels accepted until 28 s
  await query("UPDATE sensor_status SET last_audio_requested_at = $2 WHERE table_id = $1", [table.id, at(29)]);
  await ingestAudioClip(node, fakeWav(), { now: at(30) });
  assert.equal((await incidents(table.id))[0].status, "UNVERIFIED", "stays for an admin to review");
  assert.equal((await violations(table.id)).length, 0);
});

test("a late label of another sound: recorded as not a violation (IGNORED), no strike", async () => {
  env.mlServiceUrl = fakeMl.url;
  fakeMl.setResponse(() => ({ category: "Impact Noise", confidence: 0.85, top_class: "Hammer" }));
  const { node, table, reading } = await setup();
  await loud(reading, 0, 10);
  await ingestAudioClip(node, fakeWav(), { now: at(11) });
  const [row] = await incidents(table.id);
  assert.equal(row.status, "IGNORED");
  assert.equal(row.filter_reason, "non_violation_category");
  assert.equal(row.top_class, "Hammer");
  assert.equal(row.bulb_triggered, false);
  assert.equal((await status(table.id)).led_critical, false);
  assert.equal((await violations(table.id)).length, 0);
});

test("a late low-confidence label keeps the incident UNVERIFIED and still waiting", async () => {
  env.mlServiceUrl = fakeMl.url;
  fakeMl.setResponse(() => ({ category: "Loud Conversation", confidence: 0.3, top_class: "Speech" }));
  const { node, table, reading } = await setup();
  await loud(reading, 0, 10);
  await ingestAudioClip(node, fakeWav(), { now: at(11) });
  assert.equal((await incidents(table.id))[0].status, "UNVERIFIED");
  assert.ok((await status(table.id)).label_incident_id, "a later, confident label can still decide it");
  fakeMl.setResponse(() => ({ category: "Loud Conversation", confidence: 0.9, top_class: "Speech" }));
});

test("late labels never change an incident an admin already reviewed, or one that was decided", async () => {
  env.mlServiceUrl = fakeMl.url;
  fakeMl.setResponse(() => ({ category: "Loud Conversation", confidence: 0.9, top_class: "Speech" }));
  const reviewed = await setup();
  await loud(reviewed.reading, 0, 10);
  const [inc] = await incidents(reviewed.table.id);
  await query("UPDATE incidents SET status = 'DISMISSED' WHERE id = $1", [inc.id]);
  await ingestAudioClip(reviewed.node, fakeWav(), { now: at(11) });
  assert.equal((await incidents(reviewed.table.id))[0].status, "DISMISSED");
  assert.equal((await violations(reviewed.table.id)).length, 0);

  // Decided as "not a violation" at 10 s: later labels don't turn it into a strike.
  const ignored = await setup();
  await ignored.reading(0, 70);
  await ignored.label(1, "Ambient Baseline", 0.9, "Traffic noise, roadway noise");
  await loud(ignored.reading, 1, 10);
  assert.equal((await incidents(ignored.table.id))[0].status, "IGNORED");
  await ingestAudioClip(ignored.node, fakeWav(), { now: at(11) });
  assert.equal((await incidents(ignored.table.id))[0].status, "IGNORED", "only an admin can confirm it");
  assert.equal((await violations(ignored.table.id)).length, 0);
});

test("going offline clears the critical bulb and the VIOLATION display", async () => {
  const { node, table, reading, label } = await setup();
  await reading(0, 70);
  await label(1, "Loud Conversation", 0.9);
  await loud(reading, 1, 11);
  assert.equal((await status(table.id)).led_critical, true);
  await ingestStatus(node, { online: false });
  assert.equal((await status(table.id)).led_critical, false, "Last Will: bulb flag cleared");
  const shown = await serializeTable(table);
  assert.equal(shown.is_online, false);
  assert.equal(shown.led_state.critical, false, "an offline table never shows VIOLATION");

  // The stale sweep does the same for a node that just went silent.
  const silent = await setup();
  await silent.reading(0, 70);
  await silent.label(1, "Loud Conversation", 0.9);
  await loud(silent.reading, 1, 11);
  await query("UPDATE sensor_status SET last_seen = NOW() - INTERVAL '10 minutes' WHERE table_id = $1", [silent.table.id]);
  await markStaleOffline();
  assert.equal((await status(silent.table.id)).led_critical, false);
});

test("LED commands carry a send time and are not retained", () => {
  const payload = JSON.parse(buildLedPayload({ green: 5, yellow: 3, red: 1, critical: true }, Date.UTC(2026, 11, 1)));
  assert.deepEqual(payload, { green: 5, yellow: 3, red: 1, critical: true, ts: Date.UTC(2026, 11, 1) / 1000 });
});

test("a PAUSED table gives IGNORED (table_paused)", async () => {
  const { table, reading, label } = await setup({ status: "PAUSED" });
  await reading(0, 70);
  await label(1, "Loud Conversation", 0.95);
  await loud(reading, 1, 10);
  const [row] = await incidents(table.id);
  assert.equal(row.status, "IGNORED");
  assert.equal(row.filter_reason, "table_paused");
  assert.equal(row.bulb_triggered, false);
  assert.equal((await violations(table.id)).length, 0);
});

test("the violation goes to whoever sat there when the streak started", async () => {
  const { table, occupant: first, reading, label } = await setup();
  await reading(0, 70);
  await label(1, "Loud Conversation", 0.9);
  await loud(reading, 1, 5);
  // Seat change in the middle of the streak.
  await query("UPDATE table_assignments SET released_at = $2 WHERE table_id = $1 AND released_at IS NULL", [table.id, at(5.5)]);
  const second = await createOccupant();
  await query("INSERT INTO table_assignments (table_id, occupant_id, assigned_at) VALUES ($1, $2, $3)", [table.id, second.id, at(5.6)]);
  await loud(reading, 6, 10);
  const [row] = await incidents(table.id);
  assert.equal(row.occupant_id, first.id);
  assert.equal((await violations(table.id))[0].occupant_id, first.id);
});

const lastRequest = async tableId => {
  const value = (await status(tableId)).last_audio_requested_at;
  return value ? new Date(value).getTime() : null;
};

test("audio request: one request right after a fresh critical reading", async () => {
  const { table, reading } = await setup({ confirmation_seconds: 30 });
  await reading(0, 50);
  assert.equal(await lastRequest(table.id), null, "a quiet reading never asks for a clip");
  await reading(1, 70);
  assert.equal(await lastRequest(table.id), at(1).getTime(), "asked at the streak start");
});

test("audio request cooldown: at most one request every 10 s, also when streaks restart", async () => {
  const { table, reading } = await setup({ confirmation_seconds: 30 });
  await reading(0, 70);
  assert.equal(await lastRequest(table.id), at(0).getTime());
  await loud(reading, 1, 4);
  // Gap > 5 s: the streak is discarded and a new one starts at 8 s. The old
  // code forced a request at every streak start; now the cooldown still holds.
  await reading(8, 70);
  await reading(9, 70);
  assert.equal(await lastRequest(table.id), at(0).getTime(), "no request within 10 s");
  await reading(10, 70);
  assert.equal(await lastRequest(table.id), at(10).getTime(), "asked again after 10 s (the first clip never came)");
  await loud(reading, 11, 19);
  assert.equal(await lastRequest(table.id), at(10).getTime());
});

test("audio request: no request when the critical reading is not fresh", async () => {
  const { node, table } = await setup({ confirmation_seconds: 30 });
  // The reading arrived at 0 s but is only processed at 5 s (a slow queue).
  await ingestTelemetry(node, { db_level: 70 }, { now: at(0), wallClock: () => at(5) });
  assert.equal(await lastRequest(table.id), null, "a 5 s old reading does not ask for a clip");
  assert.ok((await status(table.id)).monitoring_since, "the streak itself still starts");
  // Exactly 3 s old still counts as fresh.
  await ingestTelemetry(node, { db_level: 70 }, { now: at(1), wallClock: () => at(4) });
  assert.equal(await lastRequest(table.id), at(1).getTime());
});

test("audio request: none while the previous clip is being classified (25 s limit)", async () => {
  env.mlServiceUrl = fakeMl.url;
  let release;
  fakeMl.setResponse(() => new Promise(resolve => {
    release = () => resolve({ category: "Loud Conversation", confidence: 0.9, top_class: "Speech" });
  }));
  try {
    const { node, table, reading } = await setup({ confirmation_seconds: 60 });
    await reading(0, 70);
    const clip = ingestAudioClip(node, fakeWav(), { now: at(1) }); // still classifying
    await loud(reading, 1, 12);
    assert.equal(await lastRequest(table.id), at(0).getTime(), "no request while the clip is classified");
    release();
    await clip;
    assert.equal((await status(table.id)).streak_labels.length, 1, "the label was stored");
    await reading(13, 70);
    assert.equal(await lastRequest(table.id), at(13).getTime(), "next request once the result is in");

    // A clip that never finishes classifying blocks requests for 25 s at most.
    const stuck = ingestAudioClip(node, fakeWav(), { now: at(14) });
    await loud(reading, 14, 37);
    assert.equal(await lastRequest(table.id), at(13).getTime());
    await reading(38, 70);
    assert.equal(await lastRequest(table.id), at(38).getTime(), "25 s after the request the wait ends");
    release();
    await stuck;
  } finally {
    fakeMl.setResponse(() => ({ category: "Loud Conversation", confidence: 0.9, top_class: "Speech" }));
  }
});

test("a clip's label is stored in the node's queue, after the reading being processed", async () => {
  env.mlServiceUrl = fakeMl.url;
  fakeMl.setResponse(() => ({ category: "Loud Conversation", confidence: 0.9, top_class: "Speech" }));
  const { node, table, reading } = await setup({ confirmation_seconds: 30 });
  await reading(0, 70);
  let releaseReading;
  const held = runInNodeQueue(node, () => new Promise(resolve => (releaseReading = resolve)));
  const clip = ingestAudioClip(node, fakeWav(), { now: at(1) });
  await new Promise(resolve => setTimeout(resolve, 200)); // classification is done by now
  assert.equal((await status(table.id)).streak_labels.length, 0, "waits for the reading in progress");
  releaseReading();
  await held;
  await clip;
  assert.equal((await status(table.id)).streak_labels.length, 1, "then the label is stored");
});

test("audio clips append labels to the streak atomically", async () => {
  env.mlServiceUrl = fakeMl.url;
  let n = 0;
  fakeMl.setResponse(() => ({ category: "Loud Conversation", confidence: 0.6 + (n++ % 3) / 10, top_class: "Speech" }));
  const { node, table, reading } = await setup({ confirmation_seconds: 30 });
  await reading(0, 70);
  await Promise.all(Array.from({ length: 5 }, () => ingestAudioClip(node, fakeWav(), { now: at(1) })));
  const s = await status(table.id);
  assert.equal(s.streak_labels.length, 5, "no label was lost");
  assert.equal(s.streak_labels[0].category, "Loud Conversation");
  assert.equal(s.streak_labels[0].top_class, "Speech");
  assert.equal(s.classification, "Loud Conversation");
  fakeMl.setResponse(() => ({ category: "Loud Conversation", confidence: 0.9, top_class: "Speech" }));
});

test("offline status cancels an undecided streak; ML label is kept until the table is quiet", async () => {
  const { node, table, reading } = await setup();
  await loud(reading, 0, 3);
  await ingestStatus(node, { online: false });
  let s = await status(table.id);
  assert.equal(s.is_online, false);
  assert.equal(s.monitoring_since, null);

  await query("UPDATE sensor_status SET classification = 'Impact Noise', confidence = 0.9 WHERE table_id = $1", [table.id]);
  await reading(4, 55);
  s = await status(table.id);
  assert.equal(s.classification, "Impact Noise", "a reading without a label keeps the ML label");
  assert.equal(s.is_online, true);
  await reading(5, 40);
  assert.equal((await status(table.id)).classification, null, "cleared once the table is quiet");
});

test("unknown nodes are ignored", async () => {
  await ingestTelemetry("NODE-UNKNOWN", { db_level: 70 });
  await ingestStatus("NODE-UNKNOWN", { online: true });
});
