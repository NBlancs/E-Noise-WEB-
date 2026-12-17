import * as tablesModel from "../models/tablesModel.js";
import * as sensorStatusModel from "../models/sensorStatusModel.js";
import { addReading } from "./readingWindows.js";
import { env } from "../config/env.js";
import { computeLedCounts, computeStatus } from "../utils/ledLogic.js";
import { describeViolationSound, LATE_LABEL_SECONDS } from "../utils/violationRules.js";
import { createAutomaticIncident, updateAutomaticSoundLabel } from "./incidentsService.js";
import { broadcastIncidentCreated, broadcastIncidentUpdated } from "../realtime/wsServer.js";
import { queueTableUpdate } from "../realtime/tableUpdates.js";
import {
  publishLedState, publishCriticalState, publishNodeConfiguration, resendNodeConfiguration, requestAudioClip
} from "../mqtt/mqttClient.js";
import { classifyAudioClip } from "./mlClient.js";
import { runInNodeQueue } from "./nodeQueue.js";
import { monotonicNow } from "./latencyTrace.js";
import { isLikelyWav } from "../mqtt/topics.js";

// ---- Timing rules (seconds) -----------------------------------------------
// A loud streak survives a dip below critical of up to this long.
export const DIP_TOLERANCE_SECONDS = 2;
// Devices send one reading per second. A longer silence means we can't
// know the table stayed loud: an unrecorded streak is discarded.
export const MAX_READING_GAP_SECONDS = 5;
// Audio requests: env.audioRequestCooldownSeconds (10), audioFreshReadingSeconds (3)
// and audioPendingTimeoutSeconds (25), see maybeRequestAudio below.
// LATE_LABEL_SECONDS (labels still accepted 15 s after a streak) lives in violationRules.js.
// A clip on /audio is only accepted this long after we asked for one.
export const AUDIO_ACCEPT_WINDOW_SECONDS = 10;
const CLIPS_PER_STREAK = 3;

const secondsBetween = (later, earlier) => (new Date(later).getTime() - new Date(earlier).getTime()) / 1000;
const iso = date => new Date(date).toISOString();
const warnedUnknownNodeIds = new Set();

// Per-table audio request state, in memory only (a restart forgets it; at
// worst one extra request is sent). table id -> { lastCriticalAt,
// lastRequestAt, pendingSince, clipArrived }. pendingSince = a clip was
// requested and its result has not been handled yet; clipArrived = that clip
// is here and being classified.
const audioRequests = new Map();
const audioStateFor = tableId => {
  if (!audioRequests.has(tableId)) audioRequests.set(tableId, { lastCriticalAt: null, lastRequestAt: null, pendingSince: null, clipArrived: false });
  return audioRequests.get(tableId);
};

/**
 * Per-node calibration (docs/CALIBRATION.md): the table row holds the
 * node's gain and offset, found by comparing it with a reference meter.
 * corrected = gain x raw + offset, kept in 0-200 dB. Defaults x1 / +0 dB.
 */
export function applyCalibration(rawDb, table) {
  const gain = table.calibration_gain != null ? Number(table.calibration_gain) : 1;
  const offset = table.calibration_offset_db != null ? Number(table.calibration_offset_db) : 0;
  const corrected = gain * rawDb + offset;
  return Math.round(Math.min(200, Math.max(0, corrected)) * 100) / 100;
}

/**
 * Handles one telemetry message: store the reading, run the confirmation
 * engine, send the LED state back to the device, and push the update to
 * open dashboards. `now` is when the message arrived (mqttClient.js), or a
 * simulated time in the tests.
 *
 * mqttClient.js processes messages for the same node one at a time, so two
 * readings can never run the engine at the same moment for one table.
 *
 * `wallClock` returns the current time when the engine runs (mqttClient.js
 * passes the real clock). A reading that waited longer than
 * AUDIO_FRESH_READING_SECONDS before it was processed no longer triggers an
 * audio request. Defaults to `now` (the tests' simulated time).
 */
export async function ingestTelemetry(
  nodeId, { db_level: rawDb, classification, confidence, timestamp, fw, seq, boot_id, config_version },
  { now: clock, wallClock, trace } = {}
) {
  if (!Number.isFinite(rawDb) || rawDb < 0 || rawDb > 200) return;
  const table = await tablesModel.findTelemetryTable(nodeId);
  if (!table) {
    if (!warnedUnknownNodeIds.has(nodeId)) {
      warnedUnknownNodeIds.add(nodeId);
      console.warn(`[telemetry] No table registered for sensor_node_id "${nodeId}". Add it under Table Configuration first.`);
    }
    return;
  }

  const now = clock ? new Date(clock) : new Date();
  const previous = table.previous_status;
  if (!previous) return;

  // Everything from here on (stored reading, thresholds, LEDs, violations)
  // uses the calibrated value.
  const db_level = applyCalibration(rawDb, table);

  try {
    const stored = await sensorStatusModel.recordTelemetry(table.id, {
      current_db: db_level,
      raw_db: rawDb,
      firmware_version: fw,
      classification,
      confidence,
      clearClassification: !classification && db_level < Number(table.warning_threshold),
      seenAt: iso(now),
      configVersion: config_version
    });
    if (!stored) return;

    // Remember when this table last had a critical reading (audio request rule).
    if (db_level >= Number(table.critical_threshold)) audioStateFor(table.id).lastCriticalAt = now;
    const audioClock = wallClock || (() => now);
    const identity = seq && boot_id ? [seq, boot_id] : [];
    const activeViolation = await runConfirmationEngine(table, db_level, previous, now, audioClock, identity);
    const ledCritical = activeViolation && computeStatus(db_level, table) === "CRITICAL" && table.status !== "PAUSED";
    if (config_version === Number(table.led_config_version)) {
      publishCriticalState(nodeId, ledCritical, { seq, boot_id }, trace);
    } else {
      publishLedState(nodeId, { ...computeLedCounts(db_level, table), critical: ledCritical, seq, boot_id }, trace);
    }
    if (config_version !== undefined) resendNodeConfiguration(table, nodeId, config_version);
  } catch (error) {
    logConfirmation(table, "processing_error", previous, { seq, code: error.code });
    throw error;
  } finally {
    // Keep the history window in the ordered task, after the LED decision.
    // A failed incident decision still contributes to the history window.
    if (trace) {
      trace.phase = "history_after_led";
      trace.historyStartedAt = monotonicNow();
    }
    await addReading(table.id, { db_level, classification, confidence, at: timestamp || now });
    if (trace) trace.historyFinishedAt = monotonicNow();
  }
  queueTableUpdate(table, trace);
}

// Transition logs are always available in Render. Never include audio, user
// details, connection strings or the complete telemetry payload.
function logConfirmation(table, event, streak, details = {}) {
  console.info("[confirmation]", JSON.stringify({
    node: table.sensor_node_id, event, required: Number(table.confirmation_seconds),
    critical: Number(table.critical_threshold), since: streak?.monitoring_since,
    samples: streak?.loud_samples?.length, ...details
  }));
}

// Firmware increments seq once per measured second, even if its one-slot
// outbound queue drops a reading. Count only actual samples, never fill gaps.
// Older nodes without a boot identity use the original arrival-time buckets.
function loudWindow(streak, now, dbLevel, required, identity) {
  const width = required + DIP_TOLERANCE_SECONDS;
  if (identity.length) {
    const samples = streak.loud_samples.filter(([time, , seq]) =>
      identity[0] - seq < width && now.getTime() - time < width * 1000);
    return [...samples, [now.getTime(), dbLevel, ...identity]];
  }
  const start = Date.parse(streak.monitoring_since);
  const slot = time => Math.round((time - start) / 1000);
  const current = slot(now);
  const samples = streak.loud_samples.filter(([time]) => current - slot(time) < width);
  const last = samples.at(-1);
  if (last && slot(last[0]) === current) last[1] = Math.max(last[1], dbLevel);
  else samples.push([now.getTime(), dbLevel]);
  return samples;
}

async function runConfirmationEngine(table, dbLevel, previous, now, audioClock, identity) {
  const loud = dbLevel >= Number(table.critical_threshold);
  const required = Number(table.confirmation_seconds);
  const rule = JSON.stringify([
    table.sensor_node_id, Number(table.critical_threshold), required,
    Number(table.calibration_gain), Number(table.calibration_offset_db), table.status === "PAUSED"
  ]);
  let streak = previous;

  const [seq, boot] = identity;
  const [, , lastSeq, lastBoot] = streak.loud_samples.at(-1) ?? [];
  const start = status => startStreakIfAllowed(table, status, dbLevel, now, loud, audioClock, rule, identity);
  if (streak.monitoring_since && !streak.active_incident_id) {
    let reason;
    if (streak.monitoring_rule !== rule) reason = "rule_changed";
    else if (!streak.loud_samples.length) reason = "empty_window";
    else if (boot !== lastBoot) reason = "source_changed";
    else if (lastSeq > 0xffff0000 && seq < 65536) reason = "sequence_wrap";
    if (reason) {
      logConfirmation(table, "reset", streak, { reason, seq, lastSeq });
      await sensorStatusModel.endStreak(table.id);
      return start(streak);
    }
    if (seq && seq <= lastSeq) {
      logConfirmation(table, "ignored", streak, { reason: "duplicate_or_old", seq, lastSeq });
      return false;
    }
  }

  // Reading gap: the node was silent too long during a streak.
  if (streak.monitoring_since && (!streak.last_seen || secondsBetween(now, streak.last_seen) > MAX_READING_GAP_SECONDS)) {
    logConfirmation(table, "reset", streak, { reason: "reading_gap", seq, lastSeq, gap_s: secondsBetween(now, streak.last_seen) });
    streak = await finishStreak(table, now, { cooldown: Boolean(streak.active_incident_id) });
    if (!streak) return false;
  }

  if (streak.monitoring_since) {
    // Over = the quiet spell since the last loud reading is longer than the
    // dip tolerance. For a loud reading the spell ended at the previous
    // reading, so two quiet readings followed by a loud one keep the streak.
    const quietUntil = loud ? streak.last_seen : now;
    const quietSeconds = seq && lastSeq
      ? seq - lastSeq - (loud ? 1 : 0)
      : secondsBetween(quietUntil, streak.last_loud_at || streak.monitoring_since);
    const over = Math.round(quietSeconds) > DIP_TOLERANCE_SECONDS;

    if (streak.active_incident_id) {
      // Already recorded. Keep the bulb as it is until the streak ends.
      if (!over) {
        if (loud) {
          await sensorStatusModel.continueStreak(table.id, iso(now), dbLevel);
          if (streak.label_incident_id && (streak.streak_labels?.length ?? 0) < CLIPS_PER_STREAK) {
            await maybeRequestAudio(table, now, audioClock);
          }
        }
        return Boolean(streak.led_critical);
      }
      await finishStreak(table, now);
      return false;
    }

    if (over) {
      // Elapsed time alone cannot turn sparse spikes into an incident.
      logConfirmation(table, "reset", streak, {
        reason: seq && loud ? "missing_or_quiet_slots" : "quiet", quiet_s: quietSeconds, db: dbLevel, seq, lastSeq
      });
      await sensorStatusModel.endStreak(table.id);
      return start(streak);
    }

    // Live streak, not recorded yet.
    if (loud) {
      const samples = loudWindow(streak, now, dbLevel, required, identity);
      const gapMs = now.getTime() - new Date(streak.last_seen).getTime();
      if (seq && (seq !== lastSeq + 1 || gapMs < 500 || gapMs > 1500)) {
        logConfirmation(table, "irregular_timing", streak, {
          seq, last_loud_seq: lastSeq, gap_ms: gapMs, db: dbLevel
        });
      }
      if (samples[0][0] !== streak.loud_samples[0][0]) {
        logConfirmation(table, "window_advanced", streak, { seq, lastSeq, retained: samples.length });
      }
      streak = await sensorStatusModel.updateConfirmationWindow(table.id, iso(now), samples);
      if (!boot && (streak.streak_labels?.length ?? 0) < CLIPS_PER_STREAK) await maybeRequestAudio(table, now, audioClock);
    }
    if (!loud || streak.loud_samples.length < required || secondsBetween(now, streak.monitoring_since) < required) return false;
    const critical = await decide(table, streak, now);
    if (boot && critical) await maybeRequestAudio(table, now, audioClock);
    return critical;
  }

  return start(streak);
}

async function startStreakIfAllowed(table, status, dbLevel, now, loud, audioClock, rule, identity) {
  if (!loud) return false;
  if (status.cooldown_until && new Date(status.cooldown_until) > now) {
    if (Number(status.current_db) < Number(table.critical_threshold)) {
      logConfirmation(table, "blocked", status, { reason: "cooldown", until: status.cooldown_until });
    }
    return false;
  }
  const started = await sensorStatusModel.startStreak(table.id, iso(now), dbLevel, rule, identity);
  logConfirmation(table, "started", started, { seq: identity[0], db: dbLevel });
  // ESP32 WAV uploads monopolize the telemetry socket. Ask after the
  // decision so a slow upload cannot interrupt the initial countdown.
  if (!identity.length) await maybeRequestAudio(table, now, audioClock);
  return false;
}

const lateLabelDeadline = now => iso(new Date(now).getTime() + LATE_LABEL_SECONDS * 1000);

// Clears the streak and sets the deadline for any audio still in flight.
async function finishStreak(table, now, { cooldown = false } = {}) {
  const cooldownUntil = cooldown ? iso(new Date(now).getTime() + env.violationCooldownSeconds * 1000) : null;
  return sensorStatusModel.endStreak(table.id, { cooldownUntil, labelUntil: lateLabelDeadline(now) });
}

/**
 * Asks the device for an audio clip, but only when all of these hold:
 *  - a critical reading arrived at most AUDIO_FRESH_READING_SECONDS ago
 *    (measured with `audioClock`, the time the engine is running now);
 *  - the last request was at least AUDIO_REQUEST_COOLDOWN_SECONDS ago;
 *  - the previous clip is not still on its way (that wait ends when the
 *    AUDIO_ACCEPT_WINDOW_SECONDS closes: a later clip is rejected anyway)
 *    and not still being classified (that wait ends when the result is
 *    handled, or AUDIO_PENDING_TIMEOUT_SECONDS after the request).
 * Returns true if a request was sent.
 */
async function maybeRequestAudio(table, now, audioClock) {
  if (!env.mlServiceUrl || table.status === "PAUSED") return false;
  const state = audioStateFor(table.id);
  if (!state.lastCriticalAt || secondsBetween(audioClock(), state.lastCriticalAt) > env.audioFreshReadingSeconds) return false;
  if (state.lastRequestAt && secondsBetween(now, state.lastRequestAt) < env.audioRequestCooldownSeconds) return false;
  if (state.pendingSince) {
    const waited = secondsBetween(now, state.pendingSince);
    if (!state.clipArrived && waited < AUDIO_ACCEPT_WINDOW_SECONDS) return false; // clip still on its way
    if (state.clipArrived && waited < env.audioPendingTimeoutSeconds) return false; // clip still being classified
  }

  try {
    await sensorStatusModel.markAudioRequested(table.id, iso(now));
    requestAudioClip(table.sensor_node_id);
  } catch (error) {
    console.warn(`[telemetry] Audio request failed for ${table.sensor_node_id}: ${error.message}`);
    return false;
  }
  state.lastRequestAt = now;
  state.pendingSince = now;
  state.clipArrived = false;
  return true;
}

// The requested clip was handled (label stored, or the ML service gave no
// answer): the next request may go out once the cooldown has passed.
function finishAudioRequest(tableId) {
  const state = audioRequests.get(tableId);
  if (state) {
    state.pendingSince = null;
    state.clipArrived = false;
  }
}

// Only a live loud reading can commit a decision.
async function decide(table, streak, now) {
  const confirmed = table.status !== "PAUSED";
  const label = confirmed ? describeViolationSound(streak.streak_labels || []) : null;
  const ledCritical = confirmed;
  const peak = Number(streak.peak_db);

  const startedAt = iso(streak.monitoring_since);
  const { incident, inserted } = await createAutomaticIncident(
    {
      table_id: table.id,
      ...label,
      db_level: peak,
      peak_db: peak,
      filter_reason: confirmed ? null : "table_paused",
      duration_seconds: Math.max(0, Math.round(secondsBetween(now, streak.monitoring_since))),
      bulb_triggered: ledCritical,
      status: confirmed ? "CONFIRMED" : "IGNORED",
      occurred_at: startedAt
    },
    {
      startedAt,
      async recordDecision(row, client) {
        if (!await sensorStatusModel.markStreakDecided(table.id, row.id, ledCritical, startedAt, client)) {
          throw new Error("The sensor streak changed before its incident could be recorded.");
        }
        if (confirmed) {
          await sensorStatusModel.setLabelPending(table.id, row.id, null, client);
        }
      }
    }
  );

  logConfirmation(table, inserted ? "recorded" : "reused", streak, {
    incident_id: incident.id, status: incident.status, elapsed_s: secondsBetween(now, streak.monitoring_since),
    seq: streak.loud_samples.at(-1)?.[2], peak_db: peak
  });
  if (inserted) {
    broadcastIncidentCreated(incident);
    return ledCritical;
  }
  // A previous attempt may have committed before the connection was lost.
  // Reuse that decision and refresh listeners by the existing incident ID.
  broadcastIncidentUpdated(incident);
  const persisted = await sensorStatusModel.findByTableId(table.id);
  return persisted?.active_incident_id === incident.id && Boolean(persisted.led_critical);
}

async function applyLateLabel(status, now) {
  const incidentId = status?.label_incident_id;
  if (!incidentId) return;
  if (status.label_until && new Date(status.label_until) < now) return;

  const incident = await updateAutomaticSoundLabel(incidentId, describeViolationSound(status.streak_labels || []));
  if (incident) broadcastIncidentUpdated(incident);
}

/**
 * A device sent a WAV clip (after an audio-request). Forward it to the ML
 * service and store only the label; the audio itself is never saved.
 * During a streak (or while an incident waits for a late label)
 * the label is appended to streak_labels atomically.
 *
 * Classification runs outside the node's queue (it can take seconds), but
 * storing the label runs inside it (nodeQueue.js), after any reading that is
 * being processed. So a label can't slip in between the engine reading the
 * labels and the new incident starting to wait for one.
 */
export async function ingestAudioClip(nodeId, wavBuffer, { now: clock } = {}) {
  const table = await tablesModel.findBySensorNodeId(nodeId);
  if (!table) return;

  if (!isLikelyWav(wavBuffer)) {
    console.warn(`[telemetry] Ignoring non-WAV audio payload from ${nodeId}.`);
    return;
  }

  // Only clips we asked for recently are classified. Anything else (a
  // replayed or forged message on the audio topic) is dropped unread.
  const now = clock ? new Date(clock) : new Date();
  const status = await sensorStatusModel.findByTableId(table.id);
  const asked = status?.last_audio_requested_at;
  const clipAge = asked ? secondsBetween(now, asked) : Infinity;
  if (clipAge < 0 || clipAge > AUDIO_ACCEPT_WINDOW_SECONDS) {
    console.warn(`[telemetry] Ignoring unrequested audio clip from ${nodeId}.`);
    return;
  }

  // The requested clip is here: no new request while it is being classified.
  audioStateFor(table.id).clipArrived = true;
  try {
    const result = await classifyAudioClip(wavBuffer);
    if (!result) return; // ML service asleep or down: everything else keeps working

    await runInNodeQueue(nodeId, async () => {
      const updated = await sensorStatusModel.appendStreakLabel(table.id, { ...result, at: iso(now) }, asked);
      if (!updated) return;
      await applyLateLabel(updated, now);
      queueTableUpdate(table);
    });
  } finally {
    finishAudioRequest(table.id);
  }
}

/**
 * Online/offline status message (also sent by the broker as the device's
 * Last Will). A retained "online" sets the flag but not last_seen: it may be
 * an old message, so the node only counts as online once it really reports.
 */
export async function ingestStatus(nodeId, { online }, { retained = false } = {}) {
  const table = await tablesModel.findBySensorNodeId(nodeId);
  if (!table) return;

  if (online) {
    await sensorStatusModel.setOnline(table.id, true, { touchLastSeen: !retained });
    publishNodeConfiguration(table, nodeId);
  } else {
    const offline = await sensorStatusModel.setOffline(table.id);
    if (offline) logConfirmation(table, "offline", offline, { reason: "mqtt_offline", retained });
  }

  queueTableUpdate(table);
}

export async function ingestConfigAck(nodeId, version) {
  const table = await tablesModel.findBySensorNodeId(nodeId);
  if (!table) return;
  await sensorStatusModel.recordLedConfigAck(table.id, version);
  queueTableUpdate(table);
}

// ---- Letting the database sleep (docs/DB_LOAD_PROPOSAL.md, P1) -----------
// Neon only sleeps after 5 minutes without queries. The offline sweep below
// is the only thing that queries it while every node is off, so server.js
// skips it when it can't change anything.
let lastNodeMessageAt = 0;
let lastSweepAt = null;

/** Called for every MQTT message from a node (mqttClient.js). */
export function noteNodeMessage(at = Date.now()) {
  lastNodeMessageAt = Math.max(lastNodeMessageAt, new Date(at).getTime());
}

/**
 * False when the previous sweep already ran more than SENSOR_STALE_SECONDS
 * after the last message from any node: that sweep marked every node
 * offline, and nothing has arrived since, so there is nothing to do.
 */
export function sweepNeeded(staleSeconds = env.sensorStaleSeconds) {
  if (lastSweepAt === null) return true;
  return lastNodeMessageAt >= lastSweepAt - staleSeconds * 1000;
}

/** Remembers when a successful sweep started. */
export function noteSweepDone(startedAt) {
  lastSweepAt = new Date(startedAt).getTime();
}

/**
 * Heartbeat sweep (run every 5 s from server.js). A node that loses power
 * may never send "offline" (e.g. the API was down when its Last Will fired),
 * so any sensor silent for longer than SENSOR_STALE_SECONDS is marked
 * offline here, and open dashboards get a table:update right away.
 * Returns the table ids that changed.
 */
export async function sweepStaleSensors(staleSeconds) {
  const tableIds = await sensorStatusModel.markStaleOffline(staleSeconds);
  for (const tableId of tableIds) {
    const table = await tablesModel.findById(tableId);
    if (table) queueTableUpdate(table);
  }
  return tableIds;
}
