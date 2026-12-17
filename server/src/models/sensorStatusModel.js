import { query, runnerFor } from "../config/db.js";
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
     SET is_online = $2, last_seen = CASE WHEN $3 THEN NOW() ELSE last_seen END,
         applied_led_config_version = CASE WHEN $3 THEN NULL ELSE applied_led_config_version END, updated_at = NOW()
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
export async function recordTelemetry(tableId, { current_db, raw_db, firmware_version, classification, confidence, clearClassification, seenAt, configVersion }) {
  const { rows } = await query(
    `UPDATE sensor_status
     SET is_online = TRUE, last_seen = $6, current_db = $2, raw_db = $7,
         firmware_version = COALESCE($8, firmware_version),
         classification = CASE WHEN $5 THEN NULL WHEN $3::text IS NOT NULL THEN $3 ELSE classification END,
         confidence = CASE WHEN $5 THEN NULL WHEN $3::text IS NOT NULL THEN $4 ELSE confidence END,
         applied_led_config_version = $9, updated_at = NOW()
     WHERE table_id = $1
     RETURNING *`,
    [tableId, current_db, classification ?? null, confidence ?? null, Boolean(clearClassification), seenAt,
      raw_db ?? current_db, firmware_version ?? null, configVersion ?? null]
  );
  return rows[0] || null;
}

export async function recordLedConfigAck(tableId, version) {
  await query(
    `UPDATE sensor_status SET applied_led_config_version = $2
     WHERE table_id = $1 AND is_online AND applied_led_config_version IS DISTINCT FROM $2`,
    [tableId, version]
  );
}

// ---- Loud-streak state (used by telemetryService's confirmation engine) ----
// A streak is a run of readings at/above the critical threshold, allowing
// short dips. All times are the app clock, like last_seen.

// Starts a new streak at `since` with an empty label list. An older incident
// still waiting for a late label stops waiting.
export async function startStreak(tableId, since, dbLevel, rule, identity = []) {
  const { rows } = await query(
    `UPDATE sensor_status
     SET monitoring_since = $2, last_loud_at = $2, peak_db = $3, monitoring_rule = $4, streak_labels = '[]'::jsonb,
         loud_samples = $5::jsonb, led_critical = FALSE, active_incident_id = NULL,
         label_incident_id = NULL, label_until = NULL, last_audio_requested_at = NULL, updated_at = NOW()
     WHERE table_id = $1
     RETURNING *`,
    [tableId, since, dbLevel, rule, JSON.stringify([[Date.parse(since), dbLevel, ...identity]])]
  );
  return rows[0] || null;
}

// Slide the pending window together with its attribution, peak and sound evidence.
export async function updateConfirmationWindow(tableId, at, samples) {
  const since = new Date(samples[0][0]).toISOString();
  const { rows } = await query(
    `UPDATE sensor_status
     SET monitoring_since = $2, last_loud_at = $3, peak_db = $4, loud_samples = $5::jsonb,
         streak_labels = CASE WHEN monitoring_since = $2 THEN streak_labels ELSE
           COALESCE((SELECT jsonb_agg(label) FROM jsonb_array_elements(streak_labels) label
                     WHERE (label->>'at')::timestamptz >= $2), '[]'::jsonb) END,
         updated_at = NOW()
     WHERE table_id = $1 RETURNING *`,
    [tableId, since, at, Math.max(...samples.map(sample => sample[1])), JSON.stringify(samples)]
  );
  return rows[0];
}

// Another loud reading in an already decided streak.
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
export async function markStreakDecided(tableId, incidentId, ledCritical, startedAt, client) {
  const { rows } = await runnerFor(client).query(
    `UPDATE sensor_status SET active_incident_id = $2, led_critical = $3, loud_samples = '[]'::jsonb, updated_at = NOW()
     WHERE table_id = $1 AND monitoring_since = $4 RETURNING *`,
    [tableId, incidentId, Boolean(ledCritical), startedAt]
  );
  return rows[0] || null;
}

// The streak is over (quiet, dropout, or decided after it ended). Clears
// all streak state and the bulb. cooldownUntil (or null to keep the
// current value) blocks new streaks until then. An incident waiting for
// sound metadata keeps its labels until labelUntil.
export async function endStreak(tableId, { cooldownUntil = null, labelUntil = null } = {}, client) {
  const { rows } = await runnerFor(client).query(
    `UPDATE sensor_status
     SET monitoring_since = NULL, last_loud_at = NULL, peak_db = NULL, monitoring_rule = NULL, loud_samples = '[]'::jsonb,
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

// An incident waits for sound metadata. labelUntil null = while
// its streak lasts (endStreak sets the end of the wait).
export async function setLabelPending(tableId, incidentId, labelUntil = null, client) {
  const { rows } = await runnerFor(client).query(
    `UPDATE sensor_status SET label_incident_id = $2, label_until = $3, updated_at = NOW()
     WHERE table_id = $1 RETURNING *`,
    [tableId, incidentId, labelUntil]
  );
  return rows[0] || null;
}

// The waiting incident got its label (or no longer needs one).
export async function clearLabelPending(tableId, incidentId, client) {
  await runnerFor(client).query(
    `UPDATE sensor_status
     SET label_incident_id = NULL, label_until = NULL,
         streak_labels = CASE WHEN monitoring_since IS NULL THEN '[]'::jsonb ELSE streak_labels END,
         updated_at = NOW()
     WHERE table_id = $1 AND label_incident_id = $2`,
    [tableId, incidentId]
  );
}

// An admin removed the violation while its monitored streak was still live.
export async function revokeIncidentBulb(incidentId, client) {
  const { rows } = await runnerFor(client).query(
    `UPDATE sensor_status s SET led_critical = FALSE, updated_at = NOW()
     FROM tables t
     WHERE s.table_id = t.id AND s.active_incident_id = $1 AND s.led_critical
     RETURNING s.current_db, s.applied_led_config_version, row_to_json(t) AS table_config`,
    [incidentId]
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
 * appended to the last five clips for an active streak or an incident
 * waiting for metadata. The request check guards against a stale result
 * arriving after a new streak has started.
 */
export async function appendStreakLabel(tableId, { category, confidence, top_class, at }, requestedAt) {
  const label = JSON.stringify([{ category, confidence, top_class: top_class ?? null, at }]);
  const displayCategory = category === ML_UNCLASSIFIED ? null : category;
  const { rows } = await query(
    `UPDATE sensor_status
     SET classification = $2, confidence = $3,
         streak_labels = CASE WHEN monitoring_since IS NOT NULL
                                OR (label_incident_id IS NOT NULL AND (label_until IS NULL OR label_until >= $5::timestamptz))
                              THEN (CASE WHEN jsonb_array_length(streak_labels) >= 5
                                         THEN jsonb_path_query_array(streak_labels, '$[last - 3 to last]')
                                         ELSE streak_labels END) || $4::jsonb ELSE streak_labels END,
         updated_at = NOW()
     WHERE table_id = $1 AND ($6::timestamptz IS NULL OR last_audio_requested_at = $6)
     RETURNING *`,
    [tableId, displayCategory, confidence, label, at, requestedAt ?? null]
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
     SET is_online = FALSE, led_critical = FALSE, loud_samples = '[]'::jsonb,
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
