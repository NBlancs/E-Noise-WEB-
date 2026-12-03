import * as tablesModel from "../models/tablesModel.js";
import * as sensorStatusModel from "../models/sensorStatusModel.js";
import { markBulbTriggered } from "../models/incidentsModel.js";
import { addReading } from "./readingWindows.js";
import { env } from "../config/env.js";
import { computeLedCounts } from "../utils/ledLogic.js";
import { decideVerdict, LATE_LABEL_SECONDS } from "../utils/violationRules.js";
import { createIncident, resolveUnverifiedIncident } from "./incidentsService.js";
import { serializeTable } from "./tablesService.js";
import { broadcastTableUpdate, broadcastIncidentCreated, broadcastIncidentUpdated } from "../realtime/wsServer.js";
import { publishLedState, requestAudioClip } from "../mqtt/mqttClient.js";
import { classifyAudioClip } from "./mlClient.js";
import { runInNodeQueue } from "./nodeQueue.js";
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
export async function ingestTelemetry(nodeId, { db_level: rawDb, classification, confidence, timestamp, fw }, { now: clock, wallClock } = {}) {
  const table = await tablesModel.findBySensorNodeId(nodeId);
  if (!table) {
    if (!warnedUnknownNodeIds.has(nodeId)) {
      warnedUnknownNodeIds.add(nodeId);
      console.warn(`[telemetry] No table registered for sensor_node_id "${nodeId}". Add it under Table Configuration first.`);
    }
    return;
  }

  const now = clock ? new Date(clock) : new Date();
  const previous = await sensorStatusModel.findByTableId(table.id);
  if (!previous) return;

  // Everything from here on (stored reading, thresholds, LEDs, violations)
  // uses the calibrated value.
  const db_level = applyCalibration(rawDb, table);

  // Stored as part of the table's 10 s window (readingWindows.js); the
  // engine below still sees this reading on its own, right now.
  await addReading(table.id, { db_level, classification, confidence, at: timestamp || now });
  await sensorStatusModel.recordTelemetry(table.id, {
    current_db: db_level,
    raw_db: rawDb,
    firmware_version: fw,
    classification,
    confidence,
    clearClassification: !classification && db_level < Number(table.warning_threshold),
    seenAt: iso(now)
  });

  // Remember when this table last had a critical reading (audio request rule).
  if (db_level >= Number(table.critical_threshold)) audioStateFor(table.id).lastCriticalAt = now;
  const audioClock = wallClock || (() => now);

  const ledCritical = await runConfirmationEngine(table, db_level, previous, now, audioClock);

  publishLedState(nodeId, { ...computeLedCounts(db_level, table), critical: ledCritical });
  broadcastTableUpdate(await serializeTable(table));
}

/**
 * The confirmation engine. Recording an incident depends ONLY on the dB
 * level and the table's confirmation_seconds; the sound label never decides
 * whether an incident exists, only whether it earns a strike:
 *
 * 1. A streak starts at the first reading >= critical_threshold (unless the
 *    table is in its cooldown). Dips of up to DIP_TOLERANCE_SECONDS don't
 *    end it. Audio is requested at the start, then at most every 10 s
 *    (maybeRequestAudio).
 * 2. Once it lasted confirmation_seconds the incident is recorded right
 *    away, with whatever labels arrived so far (decideVerdict):
 *      most usable labels are violation sounds  -> CONFIRMED (strike)
 *      usable labels, mostly other sounds       -> IGNORED ("not a violation")
 *      no usable label (ML down, slow, unsure)  -> UNVERIFIED
 * 3. An UNVERIFIED incident still takes labels that arrive while the streak
 *    lasts and up to LATE_LABEL_SECONDS after it ends (applyLateLabel).
 * 4. The critical bulb lights only for a CONFIRMED incident while the noise
 *    is still going.
 * 5. A streak that ends early is dropped; one interrupted by a reading gap
 *    is discarded. A recorded streak starts the cooldown.
 *
 * State lives in sensor_status, so a restart doesn't lose it. Returns the
 * new led_critical value.
 */
async function runConfirmationEngine(table, dbLevel, previous, now, audioClock) {
  const loud = dbLevel >= Number(table.critical_threshold);
  const required = Number(table.confirmation_seconds);
  let streak = previous;

  // Reading gap: the node was silent too long during a streak.
  if (streak.monitoring_since && (!streak.last_seen || secondsBetween(now, streak.last_seen) > MAX_READING_GAP_SECONDS)) {
    await finishStreak(table, now, { decided: Boolean(streak.active_incident_id) });
    streak = { ...streak, monitoring_since: null, active_incident_id: null, led_critical: false };
  }

  if (streak.monitoring_since) {
    // Over = the quiet spell since the last loud reading is longer than the
    // dip tolerance. For a loud reading the spell ended at the previous
    // reading, so two quiet readings followed by a loud one keep the streak.
    const quietUntil = loud ? streak.last_seen : now;
    const over = secondsBetween(quietUntil, streak.last_loud_at || streak.monitoring_since) > DIP_TOLERANCE_SECONDS;

    if (streak.active_incident_id) {
      // Already recorded. Keep the bulb as it is until the streak ends.
      if (!over) {
        if (loud) {
          await sensorStatusModel.continueStreak(table.id, iso(now), dbLevel);
          // Still waiting for a sound label: keep asking for clips.
          if (streak.label_incident_id) await maybeRequestAudio(table, now, audioClock);
        }
        return Boolean(streak.led_critical);
      }
      await finishStreak(table, now, { decided: true });
      return false;
    }

    if (over) {
      // Ended before it was recorded. Normally a streak is recorded the
      // moment it reaches the confirmation time; this only catches irregular
      // reading times.
      if (secondsBetween(streak.last_loud_at, streak.monitoring_since) >= required) {
        await decide(table, streak, now, { live: false });
        await finishStreak(table, now, { decided: true });
        return false;
      }
      await sensorStatusModel.endStreak(table.id);
      return startStreakIfAllowed(table, streak, dbLevel, now, loud, audioClock);
    }

    // Live streak, not recorded yet.
    if (loud) {
      streak = await sensorStatusModel.continueStreak(table.id, iso(now), dbLevel);
      await maybeRequestAudio(table, now, audioClock);
    }
    if (secondsBetween(now, streak.monitoring_since) < required) return false;
    return decide(table, streak, now, { live: true });
  }

  return startStreakIfAllowed(table, streak, dbLevel, now, loud, audioClock);
}

async function startStreakIfAllowed(table, status, dbLevel, now, loud, audioClock) {
  if (!loud) return false;
  if (status.cooldown_until && new Date(status.cooldown_until) > now) return false;
  await sensorStatusModel.startStreak(table.id, iso(now), dbLevel);
  // The table just reached the critical level: ask for a clip (same rules
  // as every other request, so a streak that keeps restarting can't flood
  // the node with requests).
  await maybeRequestAudio(table, now, audioClock);
  return false;
}

const lateLabelDeadline = now => iso(new Date(now).getTime() + LATE_LABEL_SECONDS * 1000);

// Clears the streak; a recorded one also starts the cooldown. An incident
// still waiting for a label keeps waiting for LATE_LABEL_SECONDS more.
async function finishStreak(table, now, { decided }) {
  const cooldownUntil = decided ? iso(new Date(now).getTime() + env.violationCooldownSeconds * 1000) : null;
  await sensorStatusModel.endStreak(table.id, { cooldownUntil, labelUntil: lateLabelDeadline(now) });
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
  const state = audioStateFor(table.id);
  if (!state.lastCriticalAt || secondsBetween(audioClock(), state.lastCriticalAt) > env.audioFreshReadingSeconds) return false;
  if (state.lastRequestAt && secondsBetween(now, state.lastRequestAt) < env.audioRequestCooldownSeconds) return false;
  if (state.pendingSince) {
    const waited = secondsBetween(now, state.pendingSince);
    if (!state.clipArrived && waited < AUDIO_ACCEPT_WINDOW_SECONDS) return false; // clip still on its way
    if (state.clipArrived && waited < env.audioPendingTimeoutSeconds) return false; // clip still being classified
  }

  state.lastRequestAt = now;
  state.pendingSince = now;
  state.clipArrived = false;
  requestAudioClip(table.sensor_node_id);
  await sensorStatusModel.markAudioRequested(table.id, iso(now));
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

/**
 * Records the incident. `live` = the streak is still going, so a CONFIRMED
 * incident lights the critical bulb. Returns the new led_critical.
 */
async function decide(table, streak, now, { live }) {
  let verdict = decideVerdict(streak.streak_labels || []);
  if (table.status === "PAUSED") verdict = { ...verdict, verdict: "IGNORED", status: "IGNORED", filter_reason: "table_paused" };
  // Neighbour crosstalk check ("neighbor_louder") is not done: the tables
  // table has no position/adjacency data. See CHANGES.md.

  const confirmed = verdict.status === "CONFIRMED";
  const ledCritical = live && confirmed;
  const peak = Number(streak.peak_db);
  const end = live ? now : streak.last_loud_at;

  const incident = await createIncident(
    {
      table_id: table.id,
      category: verdict.category,
      db_level: peak,
      peak_db: peak,
      confidence: verdict.confidence,
      top_class: verdict.top_class,
      filter_reason: verdict.filter_reason,
      duration_seconds: Math.max(0, Math.round(secondsBetween(end, streak.monitoring_since))),
      bulb_triggered: ledCritical,
      status: verdict.status,
      occurred_at: iso(streak.monitoring_since)
    },
    { occupantAt: iso(streak.monitoring_since) }
  );

  if (live) await sensorStatusModel.markStreakDecided(table.id, incident.id, ledCritical);
  // No usable label yet: keep listening for one (while loud, then 15 s more).
  if (verdict.status === "UNVERIFIED") await sensorStatusModel.setLabelPending(table.id, incident.id, live ? null : lateLabelDeadline(now));
  broadcastIncidentCreated(incident);
  return ledCritical;
}

/**
 * A label arrived for an UNVERIFIED incident (`status` = the sensor_status
 * row after the label was appended). With a usable label the incident
 * becomes CONFIRMED (strike; bulb only if the noise is still going) or
 * IGNORED (not a violation). Still no usable label: it stays UNVERIFIED and
 * keeps waiting. CONFIRMED / IGNORED incidents are never changed here.
 */
async function applyLateLabel(table, status, now) {
  const incidentId = status?.label_incident_id;
  if (!incidentId) return;
  if (status.label_until && new Date(status.label_until) < now) return;

  const verdict = decideVerdict(status.streak_labels || []);
  if (verdict.filter_reason === "no_classification") return;

  const incident = await resolveUnverifiedIncident(incidentId, verdict);
  if (verdict.status !== "UNVERIFIED") await sensorStatusModel.clearLabelPending(table.id, incidentId);
  if (!incident) return; // an admin reviewed it in the meantime

  if (incident.status === "CONFIRMED" && await sensorStatusModel.lightBulbIfStillLoud(table.id, incidentId)) {
    await markBulbTriggered(incidentId);
    incident.bulb_triggered = true;
    const level = status.current_db != null ? Number(status.current_db) : null;
    publishLedState(table.sensor_node_id, { ...computeLedCounts(level, table), critical: true });
  }
  broadcastIncidentUpdated(incident);
}

/**
 * A device sent a WAV clip (after an audio-request). Forward it to the ML
 * service and store only the label; the audio itself is never saved.
 * During a streak (or while an UNVERIFIED incident waits for a late label)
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
  if (!asked || secondsBetween(now, asked) > AUDIO_ACCEPT_WINDOW_SECONDS) {
    console.warn(`[telemetry] Ignoring unrequested audio clip from ${nodeId}.`);
    return;
  }

  // The requested clip is here: no new request while it is being classified.
  audioStateFor(table.id).clipArrived = true;
  try {
    const result = await classifyAudioClip(wavBuffer);
    if (!result) return; // ML service asleep or down: everything else keeps working

    await runInNodeQueue(nodeId, async () => {
      const updated = await sensorStatusModel.appendStreakLabel(table.id, { ...result, at: iso(now) });
      await applyLateLabel(table, updated, now);
      broadcastTableUpdate(await serializeTable(table));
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

  if (online) await sensorStatusModel.setOnline(table.id, true, { touchLastSeen: !retained });
  else await sensorStatusModel.setOffline(table.id);

  broadcastTableUpdate(await serializeTable(table));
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
    if (table) broadcastTableUpdate(await serializeTable(table));
  }
  return tableIds;
}
