import * as tablesModel from "../models/tablesModel.js";
import * as sensorStatusModel from "../models/sensorStatusModel.js";
import * as noiseReadingsModel from "../models/noiseReadingsModel.js";
import * as incidentsModel from "../models/incidentsModel.js";
import { ML_UNCLASSIFIED, TABLE_STATUSES } from "../data/constants.js";
import { badRequest, conflict, notFound } from "../utils/errors.js";
import * as check from "../utils/validate.js";
import { computeLedCounts, computeStatus } from "../utils/ledLogic.js";
import { serializeIncident } from "./incidentsService.js";
import { env } from "../config/env.js";
import { publishNodeConfiguration, clearNodeConfiguration } from "../mqtt/mqttClient.js";

// 24 h average/peak per table are cached for a minute: they are computed
// over up to 86,400 rows and were being recomputed on every reading.
export const STATS_CACHE_MS = 60000;
const statsCache = new Map(); // table id -> { expiresAt, result }

export function clearStatsCache() {
  statsCache.clear();
}

async function cachedStats(tableId) {
  const hit = statsCache.get(tableId);
  if (hit && Date.now() < hit.expiresAt) return hit.result;
  const entry = { expiresAt: Infinity };
  entry.result = noiseReadingsModel.statsForTable(tableId).then(stats => {
    entry.expiresAt = Date.now() + STATS_CACHE_MS;
    return stats;
  }).catch(err => {
    if (statsCache.get(tableId) === entry) statsCache.delete(tableId);
    throw err;
  });
  statsCache.set(tableId, entry);
  return entry.result;
}

// The live streak, for the dashboard's progress bar.
function monitoringBlock(table, s) {
  if (!s?.monitoring_since) return null;
  const labels = Array.isArray(s.streak_labels) ? s.streak_labels : [];
  return {
    since: s.monitoring_since,
    last_loud_at: s.last_loud_at,
    loud_seconds: s.loud_samples.length,
    // Advance only on measured evidence. Browser time can keep ticking
    // during a socket stall, even though no new reading has arrived.
    progress_seconds: Math.min(s.loud_samples.length, Math.max(0,
      Math.floor((new Date(s.last_loud_at) - new Date(s.monitoring_since)) / 1000))),
    required_seconds: Number(table.confirmation_seconds),
    label_count: labels.length,
    decided: Boolean(s.active_incident_id),
    // The violation can still receive a sound label.
    awaiting_label: Boolean(s.active_incident_id) && s.label_incident_id === s.active_incident_id,
    peak_db: s.peak_db != null ? Number(s.peak_db) : null
  };
}

// Node ids become part of MQTT topic names, so only safe characters are allowed.
const NODE_ID_PATTERN = /^[A-Za-z0-9_-]{1,100}$/;

/** Full table state for the dashboard: config + live reading + LEDs + occupant. */
export async function serializeTable(table) {
  const details = await tablesModel.dashboardDetails(table.id, env.sensorStaleSeconds);
  const stats = await cachedStats(table.id);
  const sensorStatus = details?.table_id != null ? details : null;
  const occupant = details?.occupant_id != null
    ? { id: details.occupant_id, full_name: details.occupant_name, status: details.occupant_status }
    : null;
  const online = sensorStatus?.effective_online ?? false;

  // Prefer the live value from MQTT (sensor_status); fall back to the latest
  // stored reading so a table still shows something before the first message.
  const level = sensorStatus?.current_db ?? details?.history_db;
  const dbLevel = level != null ? Number(level) : null;
  const hasLiveResult = sensorStatus?.classification != null || sensorStatus?.confidence != null;
  const classification = hasLiveResult
    ? (sensorStatus.classification ?? ML_UNCLASSIFIED)
    : (details?.history_classification ?? null);
  const confidence = hasLiveResult ? sensorStatus.confidence : details?.history_confidence;
  const status = computeStatus(dbLevel, table);

  return {
    id: table.id,
    table_number: table.table_number,
    sensor_node_id: table.sensor_node_id,
    description: table.description,
    warning_threshold: Number(table.warning_threshold),
    critical_threshold: Number(table.critical_threshold),
    confirmation_seconds: table.confirmation_seconds,
    calibration_offset_db: Number(table.calibration_offset_db ?? 0),
    calibration_gain: Number(table.calibration_gain ?? 1),
    led_config_version: Number(table.led_config_version),
    // configured_status is the admin setting (AVAILABLE/PAUSED/...);
    // status is the live noise level (SAFE/WARNING/CRITICAL).
    configured_status: table.status,
    status,
    // Online = the node said so AND reported recently (sensorStatusModel).
    is_online: online,
    // A loud streak is being timed but isn't decided yet.
    is_monitoring: Boolean(sensorStatus?.monitoring_since) && !sensorStatus?.active_incident_id,
    monitoring: monitoringBlock(table, sensorStatus),
    cooldown_until: sensorStatus?.cooldown_until && new Date(sensorStatus.cooldown_until) > new Date() ? sensorStatus.cooldown_until : null,
    sensor_status: sensorStatus
      ? {
          is_online: sensorStatus.effective_online,
          last_seen: sensorStatus.last_seen,
          // As the node sent it, before calibration (for checking a calibration).
          raw_db: sensorStatus.raw_db != null ? Number(sensorStatus.raw_db) : null,
          firmware_version: sensorStatus.firmware_version ?? null,
          applied_led_config_version: sensorStatus.applied_led_config_version == null
            ? null : Number(sensorStatus.applied_led_config_version)
        }
      : null,
    current_db: dbLevel,
    avg_db: stats.avg_db,
    peak_db: stats.peak_db,
    classification,
    confidence: confidence != null ? Number(confidence) : null,
    // Green/yellow/red follow the reading; the critical bulb only turns on
    // after the confirmation engine (telemetryService) confirms it, and never
    // for an offline node (its last state is no longer true).
    led_state: { ...computeLedCounts(dbLevel, table), critical: online && status === "CRITICAL" &&
      table.status !== "PAUSED" && Boolean(sensorStatus?.led_critical) },
    occupant,
    violation_count: details?.violation_count ?? 0,
    last_incident_at: details?.last_incident_at ?? null,
    created_at: table.created_at,
    updated_at: table.updated_at
  };
}

async function findOrFail(id) {
  const table = await tablesModel.findById(check.id(id, "Table id"));
  if (!table) throw notFound("Table not found.");
  return table;
}

// Reads and checks table fields. `current` holds the values to keep for
// fields that were not sent (when editing).
function readTableFields(body, current) {
  const pick = field => (body[field] !== undefined ? body[field] : current[field]);
  const sensorNodeId = check.text(String(pick("sensor_node_id") ?? ""), "Sensor node ID", { max: 100 });
  if (!NODE_ID_PATTERN.test(sensorNodeId)) throw badRequest("Sensor node ID can only use letters, numbers, - and _ (e.g. NODE-008).");

  const fields = {
    table_number: check.number(pick("table_number"), "Table number", { min: 1, max: 9999, integer: true }),
    sensor_node_id: sensorNodeId,
    description: check.optionalText(pick("description"), "Description", { max: 500 }),
    status: check.oneOf(pick("status"), "Status", TABLE_STATUSES),
    warning_threshold: check.number(pick("warning_threshold"), "Warning threshold", { min: 0, max: 150 }),
    critical_threshold: check.number(pick("critical_threshold"), "Critical threshold", { min: 0, max: 150 }),
    confirmation_seconds: check.number(pick("confirmation_seconds"), "Confirmation duration", { min: 1, max: 3600, integer: true }),
    // Per-node calibration (docs/CALIBRATION.md): corrected = gain x raw + offset.
    calibration_offset_db: check.number(pick("calibration_offset_db"), "Calibration offset", { min: -40, max: 40 }),
    calibration_gain: check.number(pick("calibration_gain"), "Calibration gain", { min: 0.5, max: 2 })
  };
  if (fields.warning_threshold >= fields.critical_threshold) throw badRequest("Warning threshold must be less than the critical threshold.");
  return fields;
}

async function assertNoDuplicate({ table_number, sensor_node_id, excludeId }) {
  const clash = await tablesModel.findClash({ table_number, sensor_node_id, excludeId });
  if (clash) throw conflict(Number(clash.table_number) === Number(table_number) ? "That table number is already in use." : "That sensor node ID is already in use.");
}

export async function listTables() {
  const tables = await tablesModel.findAll();
  return Promise.all(tables.map(serializeTable));
}

export async function getTable(id) {
  return serializeTable(await findOrFail(id));
}

// Thresholds come from DEFAULT_WARNING_THRESHOLD / DEFAULT_CRITICAL_THRESHOLD
// (68 / 75 dB, provisional until calibration; see config/thresholdDefaults.js).
const NEW_TABLE_DEFAULTS = {
  description: "",
  status: "AVAILABLE",
  warning_threshold: env.defaultWarningThreshold,
  critical_threshold: env.defaultCriticalThreshold,
  confirmation_seconds: 10,
  calibration_offset_db: 0,
  calibration_gain: 1
};

export async function createTable(body = {}) {
  if (body.table_number === undefined || body.table_number === "") throw badRequest("Table number is required.");
  const fields = readTableFields(body, NEW_TABLE_DEFAULTS);
  await assertNoDuplicate(fields);

  const table = await tablesModel.create(fields);
  await sensorStatusModel.createForTable(table.id);
  publishNodeConfiguration(table);
  return serializeTable(table);
}

export async function updateTable(id, body = {}) {
  const table = await findOrFail(id);
  const fields = readTableFields(body, table);
  await assertNoDuplicate({ ...fields, excludeId: table.id });
  const updated = await tablesModel.update(table.id, fields);
  if (table.sensor_node_id !== updated.sensor_node_id) clearNodeConfiguration(table.sensor_node_id);
  if (table.led_config_version !== updated.led_config_version) publishNodeConfiguration(updated);
  return serializeTable(updated);
}

export async function deleteTable(id) {
  const table = await findOrFail(id);
  const removed = await tablesModel.remove(table.id);
  if (!removed) throw notFound("Table not found.");
  clearNodeConfiguration(table.sensor_node_id);
}

export async function tableReadings(id, query = {}) {
  const table = await findOrFail(id);
  const group = query.group === undefined ? undefined : check.oneOf(query.group, "group", ["minute", "hour"]);
  const { limit } = check.paging(query, { defaultLimit: 5000, maxLimit: 10000 });
  return noiseReadingsModel.forTable(table.id, { ...check.dateRange(query), group, limit });
}

export async function tableIncidents(id) {
  const table = await findOrFail(id);
  return (await incidentsModel.forTable(table.id)).map(serializeIncident);
}
