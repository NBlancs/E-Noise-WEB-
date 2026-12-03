import { query } from "../config/db.js";
import { env } from "../config/env.js";
import { ML_UNCLASSIFIED } from "../data/constants.js";

// The one place that decides whether a sensor is online: the device said so
// (is_online) AND it reported within the last `staleSeconds`. Without the
// time check, a node that died while the API was down stayed "online"
// forever. `param` is the SQL placeholder holding staleSeconds.
export const EFFECTIVE_ONLINE = param =>
  `(is_online AND last_seen IS NOT NULL AND last_seen > NOW() - make_interval(secs => ${param}))`;

// Every row comes with `effective_online` (see above). The stored is_online
// column is kept as-is for the MQTT logic.
export async function findByTableId(tableId, staleSeconds = env.sensorStaleSeconds) {
  const { rows } = await query(
    `SELECT *, ${EFFECTIVE_ONLINE("$2")} AS effective_online FROM sensor_status WHERE table_id = $1`,
    [tableId, staleSeconds]
  );
  return rows[0] || null;
}

// Heartbeat sweep: marks silent sensors offline and returns their table ids
// so open dashboards can be told. Rows already offline are skipped.
// An offline node can't show a violation: the critical bulb flag is cleared.
export async function markStaleOffline(staleSeconds = env.sensorStaleSeconds) {
  const { rows } = await query(
    `UPDATE sensor_status SET is_online = FALSE, led_critical = FALSE, updated_at = NOW()
     WHERE is_online AND (last_seen IS NULL OR last_seen < NOW() - make_interval(secs => $1))
     RETURNING table_id`,
    [staleSeconds]
  );
  return rows.map(row => row.table_id);
}

export async function createForTable(tableId) {
  const { rows } = await query(
    `INSERT INTO sensor_status (table_id, is_online, last_seen) VALUES ($1, FALSE, NULL) RETURNING *`,
    [tableId]
  );
  return rows[0];
}

// touchLastSeen = false keeps the old last_seen (used for retained status
// messages, which don't prove the node is alive right now).
export async function setOnline(tableId, isOnline, { touchLastSeen = true } = {}) {
  const { rows } = await query(
    `UPDATE sensor_status
     SET is_online = $2, last_seen = CASE WHEN $3 THEN NOW() ELSE last_seen END, updated_at = NOW()
     WHERE table_id = $1 RETURNING *`,
    [tableId, isOnline, touchLastSeen]
  );
  return rows[0] || null;
}

// Called on every MQTT telemetry message: marks the node online and stores
// the latest reading. `seenAt` is the app's clock (the confirmation timer
// uses the same clock, so a server/database clock difference can't matter).
//
// Classification: the firmware doesn't send one, so a missing value keeps
// the last ML result instead of wiping it. When the table is quiet again
// (clearClassification), the old label is cleared.
export async function recordTelemetry(tableId, { current_db, raw_db, firmware_version, classification, confidence, clearClassification, seenAt }) {
  const { rows } = await query(
    `UPDATE sensor_status
     SET is_online = TRUE, last_seen = $6, current_db = $2, raw_db = $7,
         firmware_version = COALESCE($8, firmware_version),
         classification = CASE WHEN $5 THEN NULL WHEN $3::text IS NOT NULL THEN $3 ELSE classification END,
         confidence = CASE WHEN $5 THEN NULL WHEN $3::text IS NOT NULL THEN $4 ELSE confidence END,
         updated_at = NOW()
     WHERE table_id = $1
     RETURNING *`,
    [tableId, current_db, classification ?? null, confidence ?? null, Boolean(clearClassification), seenAt, raw_db ?? current_db, firmware_version ?? null]
  );
  return rows[0] || null;
}

// ---- Loud-streak state (used by telemetryService's confirmation engine) ----
// A streak is a run of readings at/above the critical threshold, allowing
// short dips. All times are the app clock, like last_seen.

// Starts a new streak at `since` with an empty label list. An older incident
// still waiting for a late label stops waiting.
export async function startStreak(tableId, since, dbLevel) {
  const { rows } = await query(
    `UPDATE sensor_status
     SET monitoring_since = $2, last_loud_at = $2, peak_db = $3, streak_labels = '[]'::jsonb,
         led_critical = FALSE, active_incident_id = NULL,
         label_incident_id = NULL, label_until = NULL, updated_at = NOW()
     WHERE table_id = $1
     RETURNING *`,
    [tableId, since, dbLevel]
  );
  return rows[0] || null;
}

// Another loud reading in the running streak: remember when, and the peak.
export async function continueStreak(tableId, at, dbLevel) {
  const { rows } = await query(
    `UPDATE sensor_status
     SET last_loud_at = $2, peak_db = GREATEST(COALESCE(peak_db, $3), $3), updated_at = NOW()
     WHERE table_id = $1
     RETURNING *`,
    [tableId, at, dbLevel]
  );
  return rows[0] || null;
}

// The streak was decided while it was still going: remember the incident
// (so the same streak can't create a second one) and the bulb state.
export async function markStreakDecided(tableId, incidentId, ledCritical) {
  const { rows } = await query(
    `UPDATE sensor_status SET active_incident_id = $2, led_critical = $3, updated_at = NOW()
     WHERE table_id = $1 RETURNING *`,
    [tableId, incidentId, Boolean(ledCritical)]
  );
  return rows[0] || null;
}

// The streak is over (quiet, dropout, or decided after it ended). Clears
// all streak state and the bulb. cooldownUntil (or null to keep the
// current value) blocks new streaks until then. If an UNVERIFIED incident
// is waiting for a late label, its labels are kept and it keeps waiting
// until labelUntil.
export async function endStreak(tableId, { cooldownUntil = null, labelUntil = null } = {}) {
  const { rows } = await query(
    `UPDATE sensor_status
     SET monitoring_since = NULL, last_loud_at = NULL, peak_db = NULL,
         streak_labels = CASE WHEN label_incident_id IS NOT NULL THEN streak_labels ELSE '[]'::jsonb END,
         label_until = CASE WHEN label_incident_id IS NOT NULL AND label_until IS NULL THEN $3::timestamptz ELSE label_until END,
         led_critical = FALSE, active_incident_id = NULL,
         cooldown_until = COALESCE($2, cooldown_until), updated_at = NOW()
     WHERE table_id = $1
     RETURNING *`,
    [tableId, cooldownUntil, labelUntil]
  );
  return rows[0] || null;
}

// An UNVERIFIED incident waits for a late label. labelUntil null = while
// its streak lasts (endStreak sets the end of the wait).
export async function setLabelPending(tableId, incidentId, labelUntil = null) {
  const { rows } = await query(
    `UPDATE sensor_status SET label_incident_id = $2, label_until = $3, updated_at = NOW()
     WHERE table_id = $1 RETURNING *`,
    [tableId, incidentId, labelUntil]
  );
  return rows[0] || null;
}

// The waiting incident got its label (or no longer needs one).
export async function clearLabelPending(tableId, incidentId) {
  await query(
    `UPDATE sensor_status
     SET label_incident_id = NULL, label_until = NULL,
         streak_labels = CASE WHEN monitoring_since IS NULL THEN '[]'::jsonb ELSE streak_labels END,
         updated_at = NOW()
     WHERE table_id = $1 AND label_incident_id = $2`,
    [tableId, incidentId]
  );
}

// A late label confirmed the incident of the streak that is STILL going:
// light the bulb. Does nothing if that streak already ended (returns null).
export async function lightBulbIfStillLoud(tableId, incidentId) {
  const { rows } = await query(
    `UPDATE sensor_status SET led_critical = TRUE, updated_at = NOW()
     WHERE table_id = $1 AND active_incident_id = $2 AND monitoring_since IS NOT NULL AND is_online
     RETURNING *`,
    [tableId, incidentId]
  );
  return rows[0] || null;
}

// Marks that an audio clip was just requested (app clock), for the
// "only accept audio we asked for" check. (The request cooldown itself is
// kept in memory, telemetryService.maybeRequestAudio.)
export async function markAudioRequested(tableId, at = new Date().toISOString()) {
  const { rows } = await query(
    `UPDATE sensor_status SET last_audio_requested_at = $2, updated_at = NOW() WHERE table_id = $1 RETURNING *`,
    [tableId, at]
  );
  return rows[0] || null;
}

/**
 * Stores an ML result. The label is shown on the dashboard, and it is
 * appended to streak_labels while a streak is running or an UNVERIFIED
 * incident is still waiting for a late label, in the same UPDATE, so two
 * clips finishing at the same moment can't overwrite each other.
 */
export async function appendStreakLabel(tableId, { category, confidence, top_class, at }) {
  const label = JSON.stringify([{ category, confidence, top_class: top_class ?? null, at }]);
  const { rows } = await query(
    `UPDATE sensor_status
     SET classification = $2, confidence = $3,
         streak_labels = CASE WHEN monitoring_since IS NOT NULL
                                OR (label_incident_id IS NOT NULL AND (label_until IS NULL OR label_until >= $5::timestamptz))
                              THEN streak_labels || $4::jsonb ELSE streak_labels END,
         updated_at = NOW()
     WHERE table_id = $1
     RETURNING *`,
    [tableId, category === ML_UNCLASSIFIED ? null : category, confidence, label, at]
  );
  return rows[0] || null;
}

// A node stopped publishing (MQTT Last Will fired). A decided streak is
// left alone (the reading-gap check ends it when the node is back), but an
// undecided streak is discarded: we can't know the noise lasted. The
// critical bulb flag is cleared: an offline table never shows a violation.
export async function setOffline(tableId) {
  const { rows } = await query(
    `UPDATE sensor_status
     SET is_online = FALSE, led_critical = FALSE,
         monitoring_since = CASE WHEN active_incident_id IS NOT NULL THEN monitoring_since ELSE NULL END,
         last_loud_at = CASE WHEN active_incident_id IS NOT NULL THEN last_loud_at ELSE NULL END,
         peak_db = CASE WHEN active_incident_id IS NOT NULL THEN peak_db ELSE NULL END,
         streak_labels = CASE WHEN active_incident_id IS NOT NULL THEN streak_labels ELSE '[]'::jsonb END,
         updated_at = NOW()
     WHERE table_id = $1 RETURNING *`,
    [tableId]
  );
  return rows[0] || null;
}
