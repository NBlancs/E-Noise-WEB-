// Isolated software benchmark. Run from the repository root with a dedicated
// localhost TEST_DATABASE_URL whose database name contains "test".
import assert from "node:assert/strict";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import mqtt from "mqtt";
import WebSocket from "ws";
import { startBroker } from "./broker.js";
import { startMockMl } from "./mock-ml.js";
import { buildWav } from "./firmware-model.js";

const [profile, file] = process.argv.slice(2);
const testDb = new URL(process.env.TEST_DATABASE_URL ?? "postgresql://invalid/");
assert.ok(["127.0.0.1", "localhost"].includes(testDb.hostname) && /test/i.test(testDb.pathname),
  "Set TEST_DATABASE_URL to a disposable localhost database with 'test' in its name.");
assert.ok(["legacy", "local"].includes(profile) && file, "Pass 'legacy' or 'local' and a trace output path.");
process.env.ENOISE_LATENCY = "1";
process.env.VIOLATION_COOLDOWN_SECONDS = "120";
process.env.MAX_STRIKES_PER_DAY = "1";
process.env.MIN_CONFIDENCE = "0.5";

const { app, resetDatabase, createAdmin, createTable, createOccupant, assign, query, closeDatabase } =
  await import("../../server/tests/helpers.js");
const { env } = await import("../../server/src/config/env.js");
const { createWsServer } = await import("../../server/src/realtime/wsServer.js");
const { connectMqtt, disconnectMqtt } = await import("../../server/src/mqtt/mqttClient.js");
const { drainNodeQueues } = await import("../../server/src/services/nodeQueue.js");
const { flushReadings } = await import("../../server/src/services/readingWindows.js");

async function until(get, reason) {
  const deadline = performance.now() + 5000;
  do {
    const value = await get();
    if (value) return value;
    await sleep(4);
  } while (performance.now() < deadline);
  assert.fail(reason);
}

const bootId = profile === "legacy" ? "80000250" : "80000675";
const planned = profile === "legacy"
  ? [{ name: "LEGACY", count: 250, values: [45, 46] }]
  : [{ name: "QUIET", count: 225, values: [45, 46] },
    { name: "VIOLATION", count: 225, values: [76, 77] },
    { name: "NO-CLIP", count: 225, values: [78, 79] }];
const traces = [];
const errors = [];
const originalLog = console.log;
const originalError = console.error;
const responses = new Map();
const dashboard = new Map();
const requests = new Map();

let broker, ml, http, wsServer, socket, device;
try {
  await resetDatabase();
  const admin = await createAdmin();
  for (const node of planned) {
    node.id = `NODE-P8-${node.name}`;
    node.topic = `enoise/${node.id}`;
    const table = await createTable({
      sensor_node_id: node.id, warning_threshold: 68, critical_threshold: 75, confirmation_seconds: 10
    });
    node.table = table.id;
    const result = await query("UPDATE tables SET calibration_gain=1.2, calibration_offset_db=-5 WHERE id=$1 RETURNING led_config_version", [table.id]);
    node.version = Number(result.rows[0].led_config_version);
    if (node.name === "VIOLATION" || node.name === "NO-CLIP") await assign((await createOccupant()).id, table.id);
  }

  broker = await startBroker({ port: 0, quiet: true });
  if (profile === "local") {
    ml = await startMockMl({ port: 0, quiet: true });
    env.mlServiceUrl = ml.url;
    env.mlApiKey = null;
  }
  Object.assign(env.hivemq, { host: "127.0.0.1", port: Number(new URL(broker.url).port), protocol: "mqtt", username: null, password: null });
  const backend = connectMqtt();
  while ((await once(backend, "packetreceive", { signal: AbortSignal.timeout(5000) }))[0].cmd !== "suback") {}
  http = createServer(app);
  wsServer = createWsServer(http);
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  socket = new WebSocket(`ws://127.0.0.1:${http.address().port}/ws?token=${admin.token}`);
  socket.on("message", raw => {
    const msg = JSON.parse(raw);
    if (msg.type !== "table:update") return;
    const prior = dashboard.get(msg.table.id);
    dashboard.set(msg.table.id, { count: (prior?.count ?? 0) + 1, table: msg.table });
  });
  const [ready] = await once(socket, "message", { signal: AbortSignal.timeout(5000) });
  assert.equal(JSON.parse(ready).type, "connected");

  device = await mqtt.connectAsync(broker.url, { reconnectPeriod: 0 });
  const configs = new Map();
  device.on("message", (topic, raw) => {
    const [, id, command] = topic.split("/");
    if (!raw.length) return;
    const message = JSON.parse(raw);
    if (command === "config") configs.set(id, message);
    if (command === "led" && message.boot_id === bootId &&
        Number.isInteger(message.seq) && message.seq > 0) {
      assert.equal("green" in message, profile === "legacy");
      responses.set(`${id}:${message.seq}`, message);
    }
    if (command === "audio-request") {
      requests.set(id, (requests.get(id) ?? 0) + 1);
      if (id.endsWith("-VIOLATION")) device.publish(`enoise/${id}/audio`, buildWav({ label: "talking" }));
    }
  });
  await device.subscribeAsync(["enoise/+/led", "enoise/+/config", "enoise/+/audio-request"]);
  for (const node of planned) {
    await device.publishAsync(node.topic + "/status", '{"online":true}', { qos: 1, retain: true });
    if (profile === "local") {
      const status = async () => (await query(
        "SELECT is_online, applied_led_config_version FROM sensor_status WHERE table_id=$1", [node.table]
      )).rows[0];
      await until(async () => (await status()).is_online, "Backend has not marked the virtual node online.");
      const config = await until(() => configs.get(node.id), "Missing retained config.");
      assert.equal(config.config_version, node.version);
      assert.equal(config.calibration_gain, "1.2");
      assert.equal(config.calibration_offset_db, "-5");
      await device.publishAsync(node.topic + "/config-ack", JSON.stringify({ config_version: node.version }), { qos: 1 });
      await until(async () => Number((await status()).applied_led_config_version) === node.version,
        `Missing persisted acknowledgment from ${node.name}.`);
    }
  }
  await drainNodeQueues();

  console.log = (marker, json, ...rest) => {
    if (typeof marker === "string" && marker.startsWith("[latency:")) traces.push([marker, JSON.parse(json)]);
    else originalLog(marker, ...(json === undefined ? [] : [json]), ...rest);
  };
  console.error = (...args) => { errors.push(args); originalError(...args); };

  const sent = new Set();
  const total = planned.reduce((sum, node) => sum + node.count, 0);
  const t0 = performance.now();
  for (let seq = 1; seq <= planned[0].count; seq++) {
    for (const node of planned) {
      const raw = node.values[(seq - 1) % 2];
      const before = dashboard.get(node.table)?.count ?? 0;
      await device.publishAsync(node.topic + "/telemetry", JSON.stringify({
        db_level: raw, seq, boot_id: bootId, fw: `virtual-${profile}`,
        ...(profile === "local" ? { config_version: node.version } : {})
      }));
      sent.add(`${node.id}:${seq}`);
      if (profile === "legacy") {
        await Promise.all([
          until(() => responses.has(`${node.id}:${seq}`), "Missing LED response."),
          until(() => {
            const current = dashboard.get(node.table);
            return current?.count > before && current.table.current_db === Math.round((raw * 1.2 - 5) * 100) / 100;
          }, "Missing adjusted dashboard update.")
        ]);
      }
    }
    if (profile === "legacy") await sleep(150);
    else await sleep(Math.max(0, t0 + seq * 300 - performance.now()));
  }
  await until(() => traces.filter(([kind]) => kind === "[latency:backend]").length === total, "Telemetry queue did not drain.");
  await drainNodeQueues();
  await flushReadings({ all: true });
  const traceRows = Object.fromEntries(["backend", "dashboard"].map(kind => [kind, traces.filter(([marker]) => marker === `[latency:${kind}]`).map(([, row]) => row)]));
  assert.equal(new Set(traceRows.backend.map(row => `${row.node_id}:${row.seq}`)).size, total);
  assert.equal(errors.length, 0, "Backend emitted errors during the benchmark.");
  for (const node of planned) {
    const final = await until(() => dashboard.get(node.table)?.table.current_db ===
      Math.round((node.values[(node.count - 1) % 2] * 1.2 - 5) * 100) / 100 && dashboard.get(node.table),
    "Missing final dashboard state.");
    const recorded = await query("SELECT COALESCE(SUM(samples),0) AS total FROM noise_readings WHERE table_id=$1", [node.table]);
    assert.equal(Number(recorded.rows[0].total), node.count, "Incomplete history persistence.");
    const rows = (await query("SELECT status, category FROM incidents WHERE table_id=$1", [node.table])).rows;
    const strikes = (await query("SELECT COUNT(*) FROM violations WHERE table_id=$1", [node.table])).rows[0].count;
    const loud = node.name === "VIOLATION" || node.name === "NO-CLIP";
    assert.deepEqual(rows.map(row => row.status), loud ? ["CONFIRMED"] : []);
    if (node.name === "NO-CLIP") assert.equal(rows[0].category, "General Noise");
    assert.equal(Number(strikes), loud ? 1 : 0);
    originalLog(JSON.stringify({ node: node.name, published: node.count, history_samples: Number(recorded.rows[0].total),
      websocket_updates: final.count, incidents: rows.map(row => row.status), strikes: Number(strikes), audio_requests: requests.get(node.id) ?? 0 }));
  }
  const publishedLed = traceRows.backend.filter(row => row.receive_to_led_publish_ms != null);
  assert.equal(responses.size, publishedLed.length);
  for (const row of publishedLed) assert.ok(responses.has(`${row.node_id}:${row.seq}`));
  for (const key of responses.keys()) assert.ok(sent.has(key));
  if (profile === "legacy") assert.equal(responses.size, total);
  else assert.ok(responses.size >= 18 && responses.size < total, "Expected periodic critical-only replies.");
  originalLog(JSON.stringify({ profile, readings: total, matched_led: responses.size, dashboard_traces: traceRows.dashboard.length, backend_errors: errors.length }));
} finally {
  console.log = originalLog;
  console.error = originalError;
  try {
    await writeFile(file, traces.map(([marker, row]) => `${marker} ${JSON.stringify(row)}\n`).join(""));
  } finally {
    socket?.terminate();
    if (wsServer) await new Promise(resolve => wsServer.close(resolve));
    if (http) await new Promise(resolve => http.close(resolve));
    if (device) await device.endAsync(true);
    await disconnectMqtt();
    if (broker) await broker.close();
    if (ml) await ml.close();
    await closeDatabase();
  }
}
