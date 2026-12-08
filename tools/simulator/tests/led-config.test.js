import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import mqtt from "mqtt";
import { startBroker } from "../broker.js";
import { api, bearer, resetDatabase, closeDatabase, createAdmin, createTable, query } from "../../../server/tests/helpers.js";
import { env } from "../../../server/src/config/env.js";
import { connectMqtt, disconnectMqtt } from "../../../server/src/mqtt/mqttClient.js";
import { appendStreakLabel, findByTableId } from "../../../server/src/models/sensorStatusModel.js";
import { syncLedBands } from "../../../server/src/models/tablesModel.js";

async function until(check, description) {
  for (let i = 0; i < 160; i++) {
    const value = await check();
    if (value) return value;
    await delay(25);
  }
  assert.fail(description);
}

test("retained revisions, acknowledgment, online edits, reconnect and critical-only commands", { timeout: 25000 }, async () => {
  await resetDatabase();
  const auth = bearer((await createAdmin()).token);
  const table = await createTable({
    sensor_node_id: "NODE-PHASE3", warning_threshold: 68, critical_threshold: 75, confirmation_seconds: 1
  });
  const root = "enoise/NODE-PHASE3";
  const broker = await startBroker({ port: 0, quiet: true });
  env.hivemq.host = "127.0.0.1";
  env.hivemq.port = Number(new URL(broker.url).port);
  env.hivemq.protocol = "mqtt";
  const sockets = [];
  const status = () => findByTableId(table.id);
  const applied = version => until(async () => (await status()).applied_led_config_version === String(version), "applied configuration was not recorded");

  async function device() {
    const client = mqtt.connect(broker.url, { reconnectPeriod: 0,
      will: { topic: root + "/status", payload: '{"online":false}', qos: 1, retain: true }
    });
    sockets.push(client);
    const inbox = [];
    client.on("message", (topic, payload, packet) => {
      if (payload.length) inbox.push({ topic, packet, data: JSON.parse(payload) });
    });
    await once(client, "connect", { signal: AbortSignal.timeout(4000) });
    await client.subscribeAsync([root + "/config", root + "/led"], { qos: 1 });
    const find = (suffix, predicate = () => true) => until(
      () => inbox.find(({topic, data, packet}) => topic === root + suffix && predicate(data, packet)),
      `missing MQTT message on ${suffix}`
    );
    const send = (suffix, data, retain = false) => client.publishAsync(root + suffix, JSON.stringify(data), { retain });
    await send("/status", { online: true }, true);
    return { client, inbox, find, send };
  }

  try {
    const backend = connectMqtt();
    while ((await once(backend, "packetreceive", { signal: AbortSignal.timeout(4000) }))[0].cmd !== "suback") {}
    const adminNode = await device();
    const initial = (await adminNode.find("/config")).data;
    assert.deepEqual(initial, {
      warning_threshold: "68", critical_threshold: "75", calibration_gain: "1", calibration_offset_db: "0",
      green_floor: "50", red_step: "5", config_version: Number(table.led_config_version)
    });
    await adminNode.send("/config-ack", { config_version: 0 }); // missing NVS
    await applied(0);
    await adminNode.send("/config-ack", { config_version: "invalid" });
    assert.equal((await status()).applied_led_config_version, "0");
    await adminNode.send("/config-ack", { config_version: initial.config_version });
    await applied(initial.config_version);

    const thresholds = await api().put(`/api/thresholds/${table.id}`).set(auth).send({ warning_threshold: 67.5, critical_threshold: 74 });
    assert.equal(thresholds.status, 200, JSON.stringify(thresholds.body));
    const thresholdConfig = (await adminNode.find("/config", data => data.config_version > initial.config_version)).data;
    assert.equal(thresholdConfig.warning_threshold, "67.5");
    assert.equal(thresholdConfig.critical_threshold, "74");
    const adjusted = await api().put(`/api/tables/${table.id}`).set(auth).send({ calibration_gain: 1.25, calibration_offset_db: -6.5 });
    assert.equal(adjusted.status, 200, JSON.stringify(adjusted.body));
    const config = (await adminNode.find("/config", data => data.config_version > thresholdConfig.config_version)).data;
    assert.equal(config.calibration_gain, "1.25");
    assert.equal(config.calibration_offset_db, "-6.5");
    await adminNode.send("/config-ack", { config_version: config.config_version });
    await applied(config.config_version);
    const noChange = await api().put(`/api/tables/${table.id}`).set(auth).send({ description: "Description only" });
    assert.equal(noChange.body.table.led_config_version, config.config_version);
    assert.equal(noChange.body.table.sensor_status.applied_led_config_version, config.config_version);

    const telemetry = (seq, db_level) => adminNode.send("/telemetry", { seq, db_level, config_version: config.config_version, boot_id: "012abcde" });
    await adminNode.send("/telemetry", { seq: 1, db_level: 61, config_version: initial.config_version, boot_id: "deadbeef" });
    const fallback = (await adminNode.find("/led", data => data.boot_id === "deadbeef")).data;
    assert.deepEqual([fallback.green, fallback.yellow, fallback.red], [5, 2, 0]); // 69.75 adjusted, 67.5 warning, 74 critical
    await telemetry(1, 61);
    const first = (await adminNode.find("/led", data => data.seq === 1 && data.boot_id === "012abcde")).data;
    assert.equal(first.critical, false);
    assert.ok(!("green" in first || "yellow" in first || "red" in first));
    await telemetry(2, 62);
    await until(async () => (await status()).raw_db === "62.00", "second raw reading was not recorded");
    assert.equal((await status()).current_db, "71.00"); // 62 * 1.25 - 6.5
    await telemetry(3, 68);
    const monitoring = await until(async () => (await status()).monitoring_since, "loud period did not start");
    await appendStreakLabel(table.id, { category: "Music", confidence: 0.9, at: monitoring.toISOString() });
    await delay(1100);
    await telemetry(4, 68);
    const violation = (await adminNode.find("/led", data => data.seq === 4)).data;
    assert.equal(violation.critical, true);
    assert.ok(!("green" in violation));
    assert.ok(!adminNode.inbox.some(({ topic, data }) => topic.endsWith("/led") && [2, 3].includes(data.seq)));
    await delay(2100);
    await telemetry(5, 60);
    assert.equal((await adminNode.find("/led", data => data.seq === 5)).data.critical, false);

    await adminNode.client.endAsync(true); // real broker Last Will
    await until(async () => !(await status()).is_online, "Last Will did not mark the sensor offline");
    const restarted = await device();
    const restored = (await restarted.find("/config", (data, packet) => packet.retain && data.config_version === config.config_version)).data;
    assert.deepEqual(restored, config);
    await restarted.send("/config-ack", { config_version: restored.config_version });
    await applied(config.config_version);
    await restarted.send("/telemetry", { seq: 1, db_level: 61, boot_id: "012abcdf", config_version: config.config_version });
    assert.equal((await restarted.find("/led", data => data.boot_id === "012abcdf")).data.critical, false);
    await delay(10100);
    await restarted.send("/telemetry", { seq: 2, db_level: 61, boot_id: "012abcdf", config_version: config.config_version });
    const heartbeat = (await restarted.find("/led", data => data.seq === 2)).data;
    assert.equal(heartbeat.critical, false);
    assert.ok(!("green" in heartbeat));
    await restarted.send("/telemetry", { seq: 3, db_level: 61, boot_id: "012abcdf" });
    assert.equal((await restarted.find("/led", data => data.seq === 3)).data.green, 5);

    const oldFloor = env.ledGreenFloorDb;
    const oldStep = env.ledRedStepDb;
    try {
      env.ledGreenFloorDb = 47.25;
      env.ledRedStepDb = 6;
      await syncLedBands();
      const { rows: [bands] } = await query("SELECT led_config_version, led_green_floor, led_red_step FROM tables WHERE id = $1", [table.id]);
      assert.ok(Number(bands.led_config_version) > config.config_version);
      assert.equal(bands.led_green_floor, 47.25);
      assert.equal(bands.led_red_step, 6);
      await syncLedBands();
      assert.equal((await query("SELECT led_config_version FROM tables WHERE id = $1", [table.id])).rows[0].led_config_version, bands.led_config_version);
    } finally {
      env.ledGreenFloorDb = oldFloor;
      env.ledRedStepDb = oldStep;
    }
  } finally {
    await Promise.all(sockets.map(client => client.endAsync(true)));
    await disconnectMqtt();
    await broker.close();
    await closeDatabase();
  }
});
