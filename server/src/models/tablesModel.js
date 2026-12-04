import { query } from "../config/db.js";
import { env } from "../config/env.js";
import { EFFECTIVE_ONLINE } from "./sensorStatusModel.js";
import { EFFECTIVE_STATUS } from "./occupantsModel.js";

export async function findAll() {
  const { rows } = await query("SELECT * FROM tables ORDER BY table_number ASC");
  return rows;
}

export async function findById(id) {
  const { rows } = await query("SELECT * FROM tables WHERE id = $1", [id]);
  return rows[0] || null;
}

export async function findBySensorNodeId(sensorNodeId) {
  const { rows } = await query("SELECT * FROM tables WHERE LOWER(sensor_node_id) = LOWER($1)", [sensorNodeId]);
  return rows[0] || null;
}

// A telemetry decision needs both current table settings and the previous
// status. Read both in one round trip before updating the status.
export async function findTelemetryTable(sensorNodeId) {
  const { rows } = await query(
    `SELECT t.*, row_to_json(s) AS previous_status
     FROM tables t LEFT JOIN sensor_status s ON s.table_id = t.id
     WHERE LOWER(t.sensor_node_id) = LOWER($1)`,
    [sensorNodeId]
  );
  return rows[0] || null;
}

// These are the uncached parts of the dashboard snapshot. Lateral lookups
// keep the existing per-table limits without borrowing several connections.
export async function dashboardDetails(tableId, staleSeconds) {
  const { rows } = await query(
    `SELECT s.*, ${EFFECTIVE_ONLINE("$2")} AS effective_online,
            reading.db_level AS history_db, reading.classification AS history_classification,
            reading.confidence AS history_confidence, incident.occurred_at AS last_incident_at,
            occupant.id AS occupant_id, occupant.full_name AS occupant_name,
            occupant.status AS occupant_status, occupant.violation_count
     FROM tables t
     LEFT JOIN sensor_status s ON s.table_id = t.id
     LEFT JOIN LATERAL (
       SELECT db_level, classification, confidence FROM noise_readings
       WHERE table_id = t.id ORDER BY recorded_at DESC LIMIT 1
     ) reading ON TRUE
     LEFT JOIN LATERAL (
       SELECT occurred_at FROM incidents WHERE table_id = t.id ORDER BY occurred_at DESC LIMIT 1
     ) incident ON TRUE
     LEFT JOIN table_assignments a ON a.table_id = t.id AND a.released_at IS NULL
     LEFT JOIN LATERAL (
       SELECT id, full_name, ${EFFECTIVE_STATUS} AS status,
              (SELECT COUNT(*)::int FROM violations WHERE occupant_id = occupants.id) AS violation_count
       FROM occupants WHERE id = a.occupant_id
     ) occupant ON TRUE
     WHERE t.id = $1`,
    [tableId, staleSeconds]
  );
  return rows[0] || null;
}

export async function findClash({ table_number, sensor_node_id, excludeId }) {
  const { rows } = await query(
    `SELECT * FROM tables
     WHERE ($1::int IS NULL OR id != $1)
       AND (table_number = $2 OR LOWER(sensor_node_id) = LOWER($3))
     LIMIT 1`,
    [excludeId ?? null, table_number, sensor_node_id]
  );
  return rows[0] || null;
}

export async function create({ table_number, sensor_node_id, description, status, warning_threshold, critical_threshold, confirmation_seconds, calibration_offset_db = 0, calibration_gain = 1 }) {
  const { rows } = await query(
    `INSERT INTO tables (table_number, sensor_node_id, description, status, warning_threshold, critical_threshold, confirmation_seconds,
                         calibration_offset_db, calibration_gain, led_green_floor, led_red_step)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
     RETURNING *`,
    [table_number, sensor_node_id, description, status, warning_threshold, critical_threshold, confirmation_seconds,
      calibration_offset_db, calibration_gain, env.ledGreenFloorDb, env.ledRedStepDb]
  );
  return rows[0];
}

/** Reconcile deployment-wide LED bands before advertising configurations. */
export async function syncLedBands() {
  await query(
    `UPDATE tables SET led_green_floor = $1, led_red_step = $2
     WHERE led_green_floor IS DISTINCT FROM $1 OR led_red_step IS DISTINCT FROM $2`,
    [env.ledGreenFloorDb, env.ledRedStepDb]
  );
}

export async function update(id, { table_number, sensor_node_id, description, status, warning_threshold, critical_threshold, confirmation_seconds, calibration_offset_db, calibration_gain }) {
  const { rows } = await query(
    `UPDATE tables
     SET table_number = $2, sensor_node_id = $3, description = $4, status = $5,
         warning_threshold = $6, critical_threshold = $7, confirmation_seconds = $8,
         calibration_offset_db = $9, calibration_gain = $10, updated_at = NOW()
     WHERE id = $1
     RETURNING *`,
    [id, table_number, sensor_node_id, description, status, warning_threshold, critical_threshold, confirmation_seconds, calibration_offset_db, calibration_gain]
  );
  return rows[0];
}

export async function remove(id) {
  const { rowCount } = await query("DELETE FROM tables WHERE id = $1", [id]);
  return rowCount > 0;
}
