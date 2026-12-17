// MQTT payload parsing and the confirmation engine: an incident is recorded
// from the dB level + confirmation time alone; labels describe the sound (no
// broker needed: the service functions are called directly and MQTT
// publishing is a no-op). Time is passed in explicitly ({ now }), so the
// tests simulate seconds without sleeping.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { api, bearer, createAdmin, resetDatabase, closeDatabase, createTable, createOccupant, query } from "./helpers.js";
import { startFakeMl, fakeWav } from "./fake-ml.js";
import { parseTelemetry, parseStatus, nodeIdFromTopic, isLikelyWav, buildLedPayload } from "../src/mqtt/topics.js";
import { ingestTelemetry, ingestStatus, ingestAudioClip } from "../src/services/telemetryService.js";
import { appendStreakLabel, markStaleOffline } from "../src/models/sensorStatusModel.js";
import { serializeTable } from "../src/services/tablesService.js";
import { computeLedCounts } from "../src/utils/ledLogic.js";
import { env } from "../src/config/env.js";
import { checkMlHealth, resetMlHealth } from "../src/services/mlClient.js";
import { runInNodeQueue } from "../src/services/nodeQueue.js";
import { createAutomaticIncident } from "../src/services/incidentsService.js";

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

async function setup({ confirmation_seconds = 10, critical_threshold = 60, occupant = true, status } = {}) {
  const node = `NODE-E${++nodeCounter}`;
  const table = await createTable({ sensor_node_id: node, confirmation_seconds, critical_threshold });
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

test("MQTT telemetry sequence and boot identity round-trip in the LED payload", () => {
  for (const seq of [1, 0xffffffff]) {
    const command = JSON.parse(buildLedPayload(parseTelemetry(Buffer.from(JSON.stringify({
      db_level: 62.4, seq, boot_id: "001ab2cd"
    })))));
    assert.equal(command.seq, seq);
    assert.equal(command.boot_id, "001ab2cd");
  }
  for (const seq of [0, -1, 1.5, "1", 0x100000000]) {
    const parsed = parseTelemetry(Buffer.from(JSON.stringify({ db_level: 62.4, seq, boot_id: "001ab2cd" })));
    assert.equal(parsed.seq, undefined);
    assert.equal(parsed.boot_id, undefined);
    assert.equal(parsed.db_level, 62.4);
  }
  const parsed = parseTelemetry(Buffer.from('{"db_level":62.4,"seq":12,"boot_id":"invalid"}'));
  assert.equal(parsed.seq, 12);
  assert.equal(parsed.boot_id, undefined);
});

test("the incident, strike and streak decision retry together and reuse the immutable streak key", async () => {
  const s = await setup({ confirmation_seconds: 1 });
  await s.reading(0, 70);
  await s.label(0, "Loud Conversation");
  await query("CREATE SEQUENCE decision_attempt");
  await query(`CREATE FUNCTION retry_decision() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.active_incident_id IS NOT NULL AND nextval('decision_attempt') < 3 THEN
        RAISE SQLSTATE '40001' USING MESSAGE = 'Retry the entire decision';
      END IF;
      RETURN NEW;
    END
  $$`);
  await query("CREATE TRIGGER retry_decision BEFORE UPDATE OF active_incident_id ON sensor_status FOR EACH ROW EXECUTE FUNCTION retry_decision()");
  try {
    await s.reading(1, 70);
  } finally {
    await query("DROP TRIGGER retry_decision ON sensor_status");
    await query("DROP FUNCTION retry_decision()");
  }
  assert.equal(Number((await query("SELECT last_value FROM decision_attempt")).rows[0].last_value), 3);
  const [incident] = await incidents(s.table.id);
  assert.equal(incident.status, "CONFIRMED");
  assert.equal((await status(s.table.id)).active_incident_id, incident.id);
  assert.equal((await violations(s.table.id)).length, 1);

  await query("UPDATE incidents SET occurred_at = $2 WHERE id = $1", [incident.id, at(-1)]);
  const replay = await createAutomaticIncident({
    table_id: s.table.id, db_level: 70, category: "Loud Conversation", occurred_at: at(0).toISOString()
  }, {
    startedAt: at(0).toISOString(),
    recordDecision() { assert.fail("A replay must not apply the streak decision again"); }
  });
  assert.equal(replay.inserted, false);
  assert.equal(replay.incident.id, incident.id);
  assert.equal((await incidents(s.table.id)).length, 1);
  assert.equal((await violations(s.table.id)).length, 1);
});

test("a non-retryable decision failure rolls back the incident and strike", async () => {
  const s = await setup({ confirmation_seconds: 1 });
  await s.reading(0, 70);
  await s.label(0, "Music");
  await query(`CREATE FUNCTION fail_decision() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      RAISE SQLSTATE '23514' USING MESSAGE = 'Reject the streak link';
    END
  $$`);
  await query("CREATE TRIGGER fail_decision BEFORE UPDATE OF active_incident_id ON sensor_status FOR EACH ROW EXECUTE FUNCTION fail_decision()");
  try {
    await assert.rejects(s.reading(1, 70), { code: "23514" });
  } finally {
    await query("DROP TRIGGER fail_decision ON sensor_status");
    await query("DROP FUNCTION fail_decision()");
  }
  assert.equal((await incidents(s.table.id)).length, 0);
  assert.equal((await violations(s.table.id)).length, 0);
  assert.equal((await status(s.table.id)).active_incident_id, null);
  await s.reading(2, 70);
  assert.equal((await incidents(s.table.id)).length, 1);
  assert.equal((await violations(s.table.id)).length, 1);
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
  assert.equal(s.cooldown_until, null, "verified quiet re-arms the table");
});

test("competing sound labels still produce a General Noise violation", async () => {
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
  assert.equal(lit, true);
  const rows = await incidents(table.id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, "CONFIRMED");
  assert.equal(rows[0].filter_reason, null);
  assert.equal(rows[0].category, "General Noise");
  assert.equal(rows[0].top_class, null);
  assert.equal(rows[0].bulb_triggered, true);
  assert.equal((await violations(table.id)).length, 1);
});

test("ML outage still produces a General Noise violation at the sustained time", async () => {
  const { table, reading } = await setup();
  await loud(reading, 0, 10);
  const rows = await incidents(table.id);
  assert.equal(rows.length, 1, "decided at 10 s without waiting for a label");
  assert.equal(rows[0].status, "CONFIRMED");
  assert.equal(rows[0].filter_reason, null);
  assert.equal(rows[0].category, "General Noise");
  assert.equal(rows[0].bulb_triggered, true);
  assert.equal((await status(table.id)).led_critical, true);
  assert.equal((await violations(table.id)).length, 1);
});

test("low-confidence labels preserve evidence on a General Noise violation", async () => {
  const { table, reading, label } = await setup();
  await reading(0, 70);
  await label(1, "Loud Conversation", 0.3, "Speech");
  await loud(reading, 1, 10);
  const [row] = await incidents(table.id);
  assert.equal(row.status, "CONFIRMED");
  assert.equal(row.filter_reason, null);
  assert.equal(row.top_class, "Speech");
});

test("a late Unclassified clip preserves the strike and a later speech label describes the same incident", async () => {
  env.mlServiceUrl = fakeMl.url;
  const { node, table, reading } = await setup();
  await loud(reading, 0, 10);
  const [initial] = await incidents(table.id);
  assert.equal(initial.filter_reason, null);

  fakeMl.setResponse(() => ({ category: "Unclassified", confidence: 0.3, top_class: "Speech" }));
  await ingestAudioClip(node, fakeWav(), { now: at(11) });
  const [relabeled] = await incidents(table.id);
  assert.equal(relabeled.status, "CONFIRMED");
  assert.equal(relabeled.filter_reason, null);
  assert.equal(relabeled.top_class, "Speech");
  assert.equal((await status(table.id)).label_incident_id, initial.id);
  assert.equal((await violations(table.id)).length, 1);

  fakeMl.setResponse(() => ({ category: "Loud Conversation", confidence: 0.9, top_class: "Speech" }));
  await loud(reading, 11, 20);
  await ingestAudioClip(node, fakeWav(), { now: at(21) });
  const [confirmed] = await incidents(table.id);
  assert.equal(confirmed.id, initial.id);
  assert.equal(confirmed.category, "Loud Conversation");
  assert.equal((await violations(table.id)).length, 1);
  assert.equal(confirmed.status, "CONFIRMED");
});

test("an Unclassified clip confirms General Noise and can be relabeled by an administrator", async () => {
  env.mlServiceUrl = fakeMl.url;
  fakeMl.setResponse(() => ({ category: "Unclassified", confidence: 0.49, top_class: "Typing" }));
  const { node, table, reading } = await setup();
  await reading(0, 70);
  await ingestAudioClip(node, fakeWav(), { now: at(1) });
  const shown = await serializeTable(table);
  assert.equal(shown.classification, "Unclassified");
  assert.equal(shown.confidence, 0.49);
  await loud(reading, 1, 9);
  assert.equal((await incidents(table.id)).length, 0);
  await reading(10, 70);
  const [incident] = await incidents(table.id);
  assert.equal(incident.status, "CONFIRMED");
  assert.equal(incident.filter_reason, null);
  assert.equal(incident.category, "General Noise");
  assert.equal(incident.top_class, "Typing");
  assert.equal(incident.bulb_triggered, true);
  assert.equal((await status(table.id)).led_critical, true);
  assert.equal((await violations(table.id)).length, 1);

  await ingestStatus(node, { online: false });
  const admin = await createAdmin();
  const confirmed = await api().put(`/api/incidents/${incident.id}`).set(bearer(admin.token))
    .send({ category: "Music", status: "CONFIRMED", filter_reason: null });
  assert.equal(confirmed.status, 200, confirmed.body.error);
  assert.equal(confirmed.body.incident.status, "CONFIRMED");
  assert.equal((await violations(table.id)).length, 1);
  assert.equal((await serializeTable(table)).led_state.critical, false);
});

test("dismissing an ongoing Violation revokes the bulb on subsequent loud readings", async () => {
  const { table, reading, label } = await setup();
  await reading(0, 70);
  await label(1, "Music", 0.9, "Guitar");
  await loud(reading, 1, 10);
  const [incident] = await incidents(table.id);
  assert.equal(incident.status, "CONFIRMED");
  assert.equal((await status(table.id)).led_critical, true);
  const admin = await createAdmin();
  const dismissed = await api().put(`/api/incidents/${incident.id}`).set(bearer(admin.token)).send({ status: "DISMISSED" });
  assert.equal(dismissed.status, 200, dismissed.body.error);
  assert.equal((await status(table.id)).led_critical, false);
  await reading(11, 70);
  assert.equal((await status(table.id)).led_critical, false);
  assert.equal((await violations(table.id)).length, 0);
});

test("65, 70, and 75 dB use the matching LED band and independent timer for each node", async () => {
  const first = await setup({ critical_threshold: 65, confirmation_seconds: 2 });
  const second = await setup({ critical_threshold: 70, confirmation_seconds: 2 });
  const third = await setup({ critical_threshold: 75, confirmation_seconds: 2 });

  for (const node of [first, second, third]) await node.reading(0, 45);
  assert.equal((await serializeTable(first.table)).status, "SAFE");
  assert.equal((await serializeTable(first.table)).led_state.yellow, 0);
  for (let t = 1; t <= 3; t++) {
    await Promise.all([first, second, third].map(node => node.reading(t, 70)));
  }
  for (const node of [first, second]) {
    assert.equal((await incidents(node.table.id))[0].category, "General Noise");
    assert.equal((await serializeTable(node.table)).led_state.red, 1 + (node === first ? 1 : 0));
  }
  const warning = await serializeTable(third.table);
  assert.equal(warning.status, "WARNING");
  assert.ok(warning.led_state.yellow);
  assert.equal(warning.led_state.red, 0);
  assert.equal((await incidents(third.table.id)).length, 0);

  const admin = await createAdmin();
  await third.reading(4, 72); // below the old threshold
  const update = await api().put(`/api/thresholds/${third.table.id}`).set(bearer(admin.token)).send({ critical_threshold: 70 });
  assert.equal(update.status, 200);
  await third.reading(5, 72);
  const raised = await api().put(`/api/thresholds/${third.table.id}`).set(bearer(admin.token)).send({ critical_threshold: 74 });
  assert.equal(raised.status, 200);
  await loud(third.reading, 6, 7, 75);
  assert.equal((await incidents(third.table.id)).length, 0, "time from the old threshold did not carry over");
  await third.reading(8, 75);
  const [row] = await incidents(third.table.id);
  assert.equal(row.category, "General Noise");
  assert.equal(new Date(row.occurred_at).getTime(), at(6).getTime());
});

test("quiet readings can hold an open streak but cannot create a violation", async () => {
  const { table, reading } = await setup({ confirmation_seconds: 2 });
  await reading(0, 70);
  await reading(1, 45);
  await reading(2, 45);
  assert.equal((await incidents(table.id)).length, 0);
  await reading(3, 70);
  assert.equal((await incidents(table.id))[0].status, "CONFIRMED");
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
  assert.equal((await incidents(short.table.id)).length, 0, "nine loud readings are insufficient");
  await short.reading(11, 70);
  assert.equal((await incidents(short.table.id)).length, 1, "the two quiet samples did not reset the window");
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

function deviceReading(node, time, seq, db_level = 81, boot_id = "001ab2cd") {
  return ingestTelemetry(node, { db_level, seq, boot_id, fw: "1.7.0" }, { now: at(time) });
}

test("buffered one-second readings confirm once even when MQTT delivers them in bursts", async () => {
  const { table, node } = await setup({ confirmation_seconds: 6 });
  const arrivals = [0, 1, 2, 5.8, 5.9, 6, 6.1];
  for (const [i, time] of arrivals.entries()) await deviceReading(node, time, i + 1);
  assert.equal((await incidents(table.id)).length, 1);
  await deviceReading(node, 7, 8);
  assert.equal((await violations(table.id)).length, 1);
  assert.equal((await incidents(table.id)).length, 1);
});

test("device progress freezes between samples and a WAV upload cannot delay confirmation", async () => {
  env.mlServiceUrl = fakeMl.url;
  fakeMl.setResponse(() => ({ category: "Music", confidence: 0.95, top_class: "Guitar" }));
  const { table, node } = await setup({ confirmation_seconds: 6 });
  for (let i = 0; i < 6; i++) await deviceReading(node, i, i + 1);
  assert.equal((await serializeTable(table)).monitoring.progress_seconds, 5);
  assert.equal(await lastRequest(table.id), null);
  assert.equal((await incidents(table.id)).length, 0);
  await deviceReading(node, 6, 7);
  assert.equal(await lastRequest(table.id), at(6).getTime());
  const [initial] = await incidents(table.id);
  assert.equal(initial.category, "General Noise");
  await ingestAudioClip(node, fakeWav(), { now: at(9) });
  const [updated] = await incidents(table.id);
  assert.equal(updated.id, initial.id);
  assert.equal(updated.category, "Music");
  assert.equal((await violations(table.id)).length, 1);
});

test("device gaps, duplicates, reboot and offline produce distinct diagnostics", async t => {
  const logs = [];
  t.mock.method(console, "info", (tag, data) => {
    if (tag === "[confirmation]") logs.push(JSON.parse(data));
  });
  const { table, node } = await setup({ confirmation_seconds: 6 });
  await deviceReading(node, 0, 10);
  await deviceReading(node, 1, 11);
  await deviceReading(node, 2, 11);
  await deviceReading(node, 3, 10);
  assert.equal((await status(table.id)).loud_samples.length, 2);
  await deviceReading(node, 4, 15);
  await deviceReading(node, 11, 16);
  await deviceReading(node, 12, 1, 81, "0000beef");
  await ingestStatus(node, { online: false });
  assert.deepEqual(logs.filter(l => l.reason).map(l => l.reason), [
    "duplicate_or_old", "duplicate_or_old", "missing_or_quiet_slots", "reading_gap", "source_changed", "mqtt_offline"
  ]);
  assert.equal((await incidents(table.id)).length, 0);
  assert.equal((await status(table.id)).monitoring_since, null);
});

test("two delayed quiet device samples survive while three clear the streak", async () => {
  const { table, node } = await setup({ confirmation_seconds: 6 });
  await deviceReading(node, 0, 1);
  await deviceReading(node, 3, 2, 45);
  await deviceReading(node, 3.1, 3, 45);
  await deviceReading(node, 3.2, 4);
  assert.equal((await status(table.id)).loud_samples.length, 2);
  for (let i = 5; i <= 7; i++) await deviceReading(node, i, i, 45);
  assert.equal((await status(table.id)).monitoring_since, null);
});

test("six loud seconds in eight survive jitter on the second quiet reading", async () => {
  const { table, reading } = await setup({ confirmation_seconds: 6, critical_threshold: 75 });
  await loud(reading, 0, 3, 76);
  await reading(4, 69);
  await reading(5.08, 70);
  await reading(6, 75);
  assert.equal((await incidents(table.id)).length, 0, "only five loud samples");
  assert.equal((await serializeTable(table)).monitoring.loud_seconds, 5);
  await reading(7, 81);
  await reading(8, 82);
  const logged = await incidents(table.id);
  assert.equal(logged.length, 1);
  assert.equal(logged[0].duration_seconds, 7);
  assert.equal((await violations(table.id)).length, 1);
});

test("sparse spikes and duplicate arrivals cannot fill the window or retain an expired peak", async () => {
  const { table, reading, label } = await setup({ confirmation_seconds: 6 });
  await reading(0, 99);
  await label(0, "Music");
  for (const t of [1, 3, 5, 7]) {
    await reading(t, 45);
    await reading(t + 1, 70);
    await reading(t + 1.05, 70);
  }
  assert.equal((await incidents(table.id)).length, 0);
  await loud(reading, 9, 11);
  const [row] = await incidents(table.id);
  assert.equal(Number(row.peak_db), 70);
  assert.equal(row.category, "General Noise");
  assert.equal(new Date(row.occurred_at).getTime(), at(4).getTime());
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

test("verified quiet re-arms the detector while the occupant strike cap still applies", async () => {
  const { table, reading } = await setup();
  await loud(reading, 0, 10);
  await loud(reading, 11, 13, 40);
  await loud(reading, 14, 24);
  assert.equal((await incidents(table.id)).length, 2);
  assert.equal((await violations(table.id)).length, 1);
});

test("a reading gap after a confirmed streak holds off a possible duplicate", async () => {
  const { table, reading } = await setup();
  await loud(reading, 0, 10);
  await reading(20, 70);
  assert.equal(new Date((await status(table.id)).cooldown_until).getTime(), at(140).getTime());
  await loud(reading, 21, 31);
  assert.equal((await incidents(table.id)).length, 1);
  assert.equal((await status(table.id)).monitoring_since, null, "loud readings during the cooldown start nothing");
  await loud(reading, 140, 150);
  assert.equal((await incidents(table.id)).length, 2);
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

test("with ML reachable but still pending, the violation is confirmed at exactly 10 s", async () => {
  env.mlServiceUrl = fakeMl.url;
  assert.equal(await checkMlHealth(), true);
  const { table, reading } = await setup();
  await loud(reading, 0, 9);
  assert.equal((await incidents(table.id)).length, 0);
  await reading(10, 70);
  const [row] = await incidents(table.id);
  assert.ok(row, "no 8 s wait for a label any more");
  assert.equal(row.status, "CONFIRMED");
  assert.equal(row.filter_reason, null);
  assert.equal(row.bulb_triggered, true);
  const s = await status(table.id);
  assert.equal(s.label_incident_id, row.id, "the incident waits for a late label");
  assert.equal(s.label_until, null, "while the noise lasts");
});

test("a late violation label while the noise is still going: CONFIRMED, strike, critical bulb", async () => {
  env.mlServiceUrl = fakeMl.url;
  fakeMl.setResponse(() => ({ category: "Loud Conversation", confidence: 0.9, top_class: "Speech" }));
  const { node, table, reading } = await setup();
  await loud(reading, 0, 10);
  assert.equal((await incidents(table.id))[0].status, "CONFIRMED");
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
  assert.equal(s.label_incident_id, row.id, "further clips can refine the description");
  await reading(12, 70);
  assert.equal((await status(table.id)).led_critical, true, "stays on while loud");
  await loud(reading, 13, 15, 40);
  s = await status(table.id);
  assert.equal(s.led_critical, false, "off when the noise ends");
  assert.equal((await incidents(table.id)).length, 1);
});

test("a late sound label after the noise ended updates the record without relighting the bulb", async () => {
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
  assert.equal(row.bulb_triggered, true, "the bulb was already authorized at confirmation");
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
  assert.equal((await incidents(table.id))[0].category, "General Noise");
  assert.equal((await violations(table.id)).length, 1);
});

test("a late impact label describes an existing violation", async () => {
  env.mlServiceUrl = fakeMl.url;
  fakeMl.setResponse(() => ({ category: "Impact Noise", confidence: 0.85, top_class: "Hammer" }));
  const { node, table, reading } = await setup();
  await loud(reading, 0, 10);
  await ingestAudioClip(node, fakeWav(), { now: at(11) });
  const [row] = await incidents(table.id);
  assert.equal(row.status, "CONFIRMED");
  assert.equal(row.filter_reason, null);
  assert.equal(row.top_class, "Hammer");
  assert.equal(row.category, "Impact Noise");
  assert.equal(row.bulb_triggered, true);
  assert.equal((await status(table.id)).led_critical, true);
  assert.equal((await violations(table.id)).length, 1);
});

test("a late low-confidence label preserves General Noise", async () => {
  env.mlServiceUrl = fakeMl.url;
  fakeMl.setResponse(() => ({ category: "Loud Conversation", confidence: 0.3, top_class: "Speech" }));
  const { node, table, reading } = await setup();
  await loud(reading, 0, 10);
  await ingestAudioClip(node, fakeWav(), { now: at(11) });
  assert.equal((await incidents(table.id))[0].status, "CONFIRMED");
  assert.ok((await status(table.id)).label_incident_id, "a later, confident label can still decide it");
  fakeMl.setResponse(() => ({ category: "Loud Conversation", confidence: 0.9, top_class: "Speech" }));
});

test("a late confident clip can label a violation after quiet readings clear the bulb", async () => {
  env.mlServiceUrl = fakeMl.url;
  fakeMl.setResponse(() => ({ category: "Music", confidence: 0.9, top_class: "Guitar" }));
  const { node, table, reading } = await setup();
  await loud(reading, 0, 10);
  await loud(reading, 11, 14, 40);
  await ingestAudioClip(node, fakeWav(), { now: at(16) });
  const [incident] = await incidents(table.id);
  assert.equal(incident.status, "CONFIRMED");
  assert.equal((await violations(table.id)).length, 1);
  assert.equal(incident.bulb_triggered, true);
  assert.equal((await status(table.id)).led_critical, false);
});

test("late labels never replace an administrator?s correction", async () => {
  env.mlServiceUrl = fakeMl.url;
  fakeMl.setResponse(() => ({ category: "Loud Conversation", confidence: 0.9, top_class: "Speech" }));
  const { node, table, reading } = await setup();
  await loud(reading, 0, 10);
  const [incident] = await incidents(table.id);
  const admin = await createAdmin();
  const response = await api().put(`/api/incidents/${incident.id}`).set(bearer(admin.token))
    .send({ category: "Music" });
  assert.equal(response.status, 200, response.body.error);
  await ingestAudioClip(node, fakeWav(), { now: at(11) });
  assert.equal((await incidents(table.id))[0].category, "Music");
  assert.equal((await violations(table.id)).length, 1);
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
