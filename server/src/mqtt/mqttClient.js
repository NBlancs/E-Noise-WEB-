import mqtt from "mqtt";
import { env } from "../config/env.js";
import {
  TELEMETRY_SUBSCRIBE_FILTER,
  STATUS_SUBSCRIBE_FILTER,
  AUDIO_SUBSCRIBE_FILTER,
  CONFIG_ACK_SUBSCRIBE_FILTER,
  nodeIdFromTopic,
  parseTelemetry,
  parseStatus,
  parseConfigAck,
  buildNodeConfig,
  configTopic,
  ledTopic,
  buildLedPayload,
  audioRequestTopic,
  buildAudioRequestPayload
} from "./topics.js";
import { ingestTelemetry, ingestStatus, ingestAudioClip, ingestConfigAck, noteNodeMessage } from "../services/telemetryService.js";
import { runInNodeQueue } from "../services/nodeQueue.js";
import { monotonicNow, traceTelemetry } from "../services/latencyTrace.js";
import * as tablesModel from "../models/tablesModel.js";

let client = null;
const CRITICAL_HEARTBEAT_MS = 10000;
const CONFIG_RETRY_MS = 10000;
const criticalCommands = new Map();
const publishedConfigs = new Map();

// Messages from the same node are handled one after another (in order), so
// the confirmation rule never runs twice at once for one table. Different
// nodes still run in parallel (services/nodeQueue.js).
function runInOrder(nodeId, task) {
  return runInNodeQueue(nodeId, task)
    .then(() => noteNodeMessage())
    .catch(err => console.error(`[mqtt] Failed to process message from ${nodeId}:`, err.message));
}

/**
 * Connects to HiveMQ Cloud over TLS and subscribes to every node's
 * telemetry/status topics. If HIVEMQ_HOST isn't configured (no hardware
 * yet), this logs a warning and does nothing else — the REST API and
 * dashboard work fine without it; only live device data is unavailable.
 */
export function connectMqtt() {
  if (!env.hivemq.host) {
    console.warn("[mqtt] HIVEMQ_HOST is not set — skipping MQTT connection. Set it in server/.env once hardware is available.");
    return null;
  }

  client = mqtt.connect({
    host: env.hivemq.host,
    port: env.hivemq.port,
    // Defaults to TLS (HiveMQ Cloud). MQTT_PROTOCOL=mqtt lets local testing
    // point at a plain, non-TLS broker (e.g. a local Mosquitto instance)
    // without touching the production HiveMQ Cloud path.
    protocol: env.hivemq.protocol,
    username: env.hivemq.username || undefined,
    password: env.hivemq.password || undefined,
    clientId: `enoise-backend-${Math.random().toString(16).slice(2, 10)}`,
    clean: true,
    reconnectPeriod: 3000
  });

  client.on("connect", () => {
    console.log(`[mqtt] Connected to ${env.hivemq.host}:${env.hivemq.port}`);
    criticalCommands.clear();
    const filters = [TELEMETRY_SUBSCRIBE_FILTER, STATUS_SUBSCRIBE_FILTER, AUDIO_SUBSCRIBE_FILTER, CONFIG_ACK_SUBSCRIBE_FILTER];
    client.subscribe(filters, { qos: 1 }, err => {
      if (err) console.error("[mqtt] Subscribe failed:", err.message);
      else console.log(`[mqtt] Subscribed: ${filters.join(", ")}`);
    });
    syncBrokerConfiguration();
  });

  client.on("reconnect", () => console.warn("[mqtt] Reconnecting..."));
  client.on("error", err => console.error("[mqtt] Connection error:", err.message));
  client.on("offline", () => console.warn("[mqtt] Broker connection offline."));

  client.on("message", (topic, payload, packet) => {
    const receivedAtMonotonic = env.latencyMetrics ? monotonicNow() : null;
    const nodeId = nodeIdFromTopic(topic);
    if (!nodeId) return;
    // The time the message ARRIVED. Messages of one node are processed one
    // after another, so when the database is slow a reading may be handled a
    // little later; the loud-streak timer must still use the real time.
    const receivedAt = new Date();
    noteNodeMessage(receivedAt);

    if (topic.endsWith("/telemetry")) {
      const parsed = parseTelemetry(payload);
      if (parsed.error) return console.warn(`[mqtt] Bad telemetry from ${nodeId}: ${parsed.error}`);
      // wallClock: a reading that waited too long in the queue is no longer
      // "fresh", so it does not trigger an audio request.
      const ingest = trace => ingestTelemetry(nodeId, parsed, { now: receivedAt, wallClock: () => new Date(), trace });
      if (receivedAtMonotonic != null && parsed.seq !== undefined) {
        const identity = { node_id: nodeId, seq: parsed.seq, boot_id: parsed.boot_id, fw: parsed.fw };
        const enqueuedAt = monotonicNow();
        runInOrder(nodeId, () => traceTelemetry(identity, receivedAtMonotonic, enqueuedAt, ingest));
      } else {
        runInOrder(nodeId, () => ingest());
      }
    } else if (topic.endsWith("/status")) {
      const parsed = parseStatus(payload);
      if (parsed.error) return console.warn(`[mqtt] Bad status from ${nodeId}: ${parsed.error}`);
      // A retained status is the broker replaying an old message (e.g. right
      // after the API restarts), not proof that the node is alive now.
      runInOrder(nodeId, () => {
        criticalCommands.delete(nodeId);
        return ingestStatus(nodeId, parsed, { retained: Boolean(packet?.retain) });
      });
    } else if (topic.endsWith("/config-ack")) {
      if (packet?.retain) return; // an older session's ACK is not current state
      const version = parseConfigAck(payload);
      if (version !== null) runInOrder(nodeId, () => ingestConfigAck(nodeId, version));
    } else if (topic.endsWith("/audio")) {
      // Binary WAV clip. Classification can take seconds (or the ML
      // service may be asleep), so it does not hold up the telemetry queue;
      // only storing the label runs in the node's queue (ingestAudioClip).
      // The buffer only lives in memory; it is never written to disk.
      ingestAudioClip(nodeId, payload, { now: receivedAt }).catch(err => console.error(`[mqtt] Audio from ${nodeId} failed:`, err.message));
    }
  });

  return client;
}

/**
 * Publish retained configuration on each broker connection and remove
 * legacy retained LED commands. Current critical commands are ephemeral.
 */
async function syncBrokerConfiguration() {
  try {
    await tablesModel.syncLedBands();
    const tables = await tablesModel.findAll();
    if (!client?.connected) return;
    for (const table of tables) {
      client.publish(ledTopic(table.sensor_node_id), "", { qos: 1, retain: true });
      publishNodeConfiguration(table);
    }
  } catch (err) {
    console.warn(`[mqtt] Could not synchronize retained node configuration: ${err.message}`);
  }
}

export function publishNodeConfiguration(table, nodeId = table.sensor_node_id) {
  if (!client?.connected) return;
  const config = buildNodeConfig(table);
  if (config.config_version < (publishedConfigs.get(nodeId)?.version ?? 0)) return;
  client.publish(configTopic(nodeId), JSON.stringify(config), { qos: 1, retain: true });
  publishedConfigs.set(nodeId, { version: config.config_version, at: performance.now() });
}

export function resendNodeConfiguration(table, nodeId, appliedVersion) {
  if (appliedVersion === Number(table.led_config_version)) return;
  const sent = publishedConfigs.get(nodeId);
  if (!sent || sent.version !== Number(table.led_config_version) || performance.now() - sent.at >= CONFIG_RETRY_MS) {
    publishNodeConfiguration(table, nodeId);
  }
}

export function clearNodeConfiguration(nodeId) {
  criticalCommands.delete(nodeId);
  publishedConfigs.delete(nodeId);
  if (client?.connected) client.publish(configTopic(nodeId), "", { qos: 1, retain: true });
}

/** Closes the broker connection (used on shutdown). */
export function disconnectMqtt() {
  return new Promise(resolve => (client ? client.end(false, {}, resolve) : resolve()));
}

/**
 * Publishes the authoritative LED state back to a device. Not retained: a
 * node receives a fresh command after reconnect or its next reading.
 * Returns whether the command was submitted to a connected client.
 */
export function publishLedState(nodeId, ledState, trace) {
  if (!client?.connected) return false;
  if (ledState.green !== undefined) criticalCommands.delete(nodeId);
  const topic = ledTopic(nodeId);
  const payload = buildLedPayload(ledState);
  if (trace) trace.ledPublishAt = monotonicNow();
  client.publish(topic, payload, { qos: 1, retain: false });
  return true;
}

// Local bars need only a change of critical authorization or a heartbeat
// before their 30 s command timeout. Send an initial state on each connection.
export function publishCriticalState(nodeId, critical, correlation = {}, trace) {
  const previous = criticalCommands.get(nodeId);
  const bootId = correlation.boot_id ?? previous?.bootId;
  const now = performance.now();
  if (previous && previous.critical === critical && previous.bootId === bootId && now - previous.at < CRITICAL_HEARTBEAT_MS) return;
  if (publishLedState(nodeId, { critical, ...correlation }, trace)) {
    criticalCommands.set(nodeId, { critical, bootId, at: now });
  }
}

/**
 * Asks a device to capture and publish one audio clip now. Not
 * retained — it's a one-off instruction, not standing state. Silently
 * no-ops if MQTT isn't connected, same as publishLedState.
 */
export function requestAudioClip(nodeId) {
  if (!client || !client.connected) return;
  client.publish(audioRequestTopic(nodeId), buildAudioRequestPayload(), { qos: 1 });
}
