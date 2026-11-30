// Project E-Noise MQTT topics and payloads.
//
// Topics are namespaced under "enoise/<sensor_node_id>/..." — sensor_node_id
// is the same string already stored on the `tables` row (e.g. "NODE-004")
// and configured on the device itself, so no separate device registry is
// needed beyond the existing tables table.
//
//   enoise/<node>/telemetry      device -> backend   raw dB (+ optional ML)
//   enoise/<node>/status         device -> backend   online/offline (retained + LWT)
//   enoise/<node>/led            backend -> device    authoritative LED state
//   enoise/<node>/audio-request  backend -> device    "capture and send one clip now"
//   enoise/<node>/audio          device -> backend    binary WAV clip for YAMNet classification
//
// Backend subscribes with single-level wildcards: "enoise/+/telemetry",
// "enoise/+/status" and "enoise/+/audio". QoS 1 everywhere — readings can't
// get lost, but a duplicate delivery is harmless (one extra reading in a
// 10 s average, or one extra classification call).

import { ML_CATEGORIES } from "../data/constants.js";

export const TOPIC_PREFIX = "enoise";

export function telemetryTopic(nodeId) {
  return `${TOPIC_PREFIX}/${nodeId}/telemetry`;
}
export function statusTopic(nodeId) {
  return `${TOPIC_PREFIX}/${nodeId}/status`;
}
export function ledTopic(nodeId) {
  return `${TOPIC_PREFIX}/${nodeId}/led`;
}
export function audioRequestTopic(nodeId) {
  return `${TOPIC_PREFIX}/${nodeId}/audio-request`;
}
export function audioTopic(nodeId) {
  return `${TOPIC_PREFIX}/${nodeId}/audio`;
}

export const TELEMETRY_SUBSCRIBE_FILTER = `${TOPIC_PREFIX}/+/telemetry`;
export const STATUS_SUBSCRIBE_FILTER = `${TOPIC_PREFIX}/+/status`;
export const AUDIO_SUBSCRIBE_FILTER = `${TOPIC_PREFIX}/+/audio`;


/**
 * Extract the node id from a topic that matched one of the wildcard filters
 * above, e.g. "enoise/NODE-004/telemetry" -> "NODE-004". Returns null if the
 * topic doesn't have the expected shape.
 */
export function nodeIdFromTopic(topic) {
  const parts = topic.split("/");
  if (parts.length !== 3 || parts[0] !== TOPIC_PREFIX) return null;
  return parts[1];
}

/**
 * Telemetry payload published by the device, once per sample:
 *   {
 *     "db_level": 62.4,
 *     "fw": "1.1.0",                  // optional, firmware version               // required, estimated dB from the MAX9814 (no A-weighting, see firmware)
 *     "classification": "Loud Conversation",   // optional — omit if the device
 *     "confidence": 0.87,                      //   doesn't run on-device inference;
 *                                               //   YAMNet runs server-side
 *     "timestamp": "2026-09-17T10:15:00Z"       // optional, device RTC/NTP time (ISO 8601)
 *   }
 * Only db_level is required. Anything else missing/invalid is dropped, not
 * rejected — a device with no RTC just gets server receipt time instead.
 */
export function parseTelemetry(raw) {
  let data;
  try {
    data = JSON.parse(raw.toString("utf8"));
  } catch {
    return { error: "Payload is not valid JSON." };
  }
  if (!data || typeof data !== "object") return { error: "Payload must be a JSON object." };

  const db_level = Number(data.db_level);
  if (!Number.isFinite(db_level)) return { error: "db_level is required and must be a number." };
  if (db_level < 0 || db_level > 200) return { error: "db_level must be between 0 and 200." };

  let classification = null;
  if (data.classification != null) {
    classification = String(data.classification);
    if (!ML_CATEGORIES.includes(classification)) classification = null;
  }

  let confidence = null;
  const conf = Number(data.confidence);
  if (data.confidence != null && Number.isFinite(conf) && conf >= 0 && conf <= 1) confidence = conf;

  // Firmware version, e.g. "1.1.0" (firmware 1.1+). Anything odd is dropped.
  const fw = typeof data.fw === "string" && /^[A-Za-z0-9._+-]{1,20}$/.test(data.fw) ? data.fw : null;

  let timestamp = null;
  if (data.timestamp) {
    // Ignore device clocks that are clearly wrong (more than a day off).
    const parsed = new Date(data.timestamp);
    if (!Number.isNaN(parsed.getTime()) && Math.abs(parsed.getTime() - Date.now()) < 24 * 60 * 60 * 1000) {
      timestamp = parsed.toISOString();
    }
  }

  return { db_level, classification, confidence, timestamp, fw };
}

/**
 * Status payload, retained on the broker and also used as the device's MQTT
 * Last Will (so a dropped connection reports itself offline automatically):
 *   { "online": true }
 */
export function parseStatus(raw) {
  try {
    const data = JSON.parse(raw.toString("utf8"));
    return { online: Boolean(data.online) };
  } catch {
    return { error: "Payload is not valid JSON." };
  }
}

/**
 * LED command the backend publishes back to the device after every reading,
 * so the physical 11-LED array always shows the same state as the dashboard
 * (the device never decides this itself):
 *   { "green": 5, "yellow": 3, "red": 0, "critical": false, "ts": 1764560000 }
 * ts = when it was sent (Unix seconds). Firmware 1.2.0+ ignores a command
 * that is more than 15 s old, so an old state is never shown after a
 * reconnect. Not retained (mqttClient.js).
 */
export function buildLedPayload({ green, yellow, red, critical }, now = Date.now()) {
  return JSON.stringify({ green, yellow, red, critical: Boolean(critical), ts: Math.floor(now / 1000) });
}

/**
 * Audio capture request (backend -> device). Trivial/empty payload —
 * the topic itself is the instruction, nothing to configure per-request.
 * Not retained: it's a one-off "do this now", not a standing state.
 */
export function buildAudioRequestPayload() {
  return JSON.stringify({ request: "capture" });
}

/**
 * Audio clip (device -> backend): a raw WAV file, mono 16-bit PCM
 * at 16 kHz (YAMNet's native input rate), ~1 second long. Sent as a binary
 * MQTT payload, NOT JSON — mqttClient.js passes the Buffer straight through
 * to the ML service unmodified. Raw audio is never stored (privacy):
 * this buffer is only ever held in memory long enough to forward it to the
 * classifier (server/src/services/mlClient.js) and is never written to
 * disk or the database — only the resulting {category, confidence} is.
 */
export function isLikelyWav(buffer) {
  return Buffer.isBuffer(buffer) && buffer.length > 44 && buffer.toString("ascii", 0, 4) === "RIFF" && buffer.toString("ascii", 8, 12) === "WAVE";
}
