import * as incidentsModel from "../models/incidentsModel.js";
import * as tablesModel from "../models/tablesModel.js";
import * as tableAssignmentsModel from "../models/tableAssignmentsModel.js";
import * as occupantsModel from "../models/occupantsModel.js";
import { clearLabelPending, revokeIncidentBulb } from "../models/sensorStatusModel.js";
import { withTransaction } from "../config/db.js";
import { INCIDENT_STATUSES, FILTER_REASONS, VIOLATION_CATEGORIES } from "../data/constants.js";
import { badRequest, notFound } from "../utils/errors.js";
import * as check from "../utils/validate.js";
import { recordViolationIfApplicable, removeViolationForIncident } from "./violationsService.js";
import { retryPersistence } from "./persistenceRetry.js";
import { runInNodeQueue } from "./nodeQueue.js";
import { publishCriticalState, publishLedState } from "../mqtt/mqttClient.js";
import { queueTableUpdate } from "../realtime/tableUpdates.js";
import { computeLedCounts } from "../utils/ledLogic.js";

/** API shape for one incident row (from the joined queries in incidentsModel). */
export function serializeIncident(row) {
  return {
    id: row.id,
    table_id: row.table_id,
    occupant_id: row.occupant_id,
    category: row.category,
    db_level: Number(row.db_level),
    confidence: row.confidence != null ? Number(row.confidence) : null,
    peak_db: row.peak_db != null ? Number(row.peak_db) : null,
    top_class: row.top_class ?? null,
    filter_reason: row.filter_reason ?? null,
    duration_seconds: row.duration_seconds,
    bulb_triggered: row.bulb_triggered,
    status: row.status,
    notes: row.notes,
    occurred_at: row.occurred_at,
    created_at: row.created_at,
    table: row.table_number != null ? { id: row.table_id, table_number: row.table_number } : null,
    occupant: row.occupant_id ? { id: row.occupant_id, full_name: row.occupant_name } : null
  };
}

// Checks every field that may be sent when creating or editing an incident.
// With partial=true, missing fields are left undefined (= not changed).
// A category is required only for CONFIRMED incidents (filtered ones may
// have no label at all).
function readIncidentFields(body, { partial }) {
  const has = field => body[field] !== undefined;
  const blank = field => body[field] === null || body[field] === "";
  const fields = {};
  if (!partial || has("category")) fields.category = !has("category") || blank("category") ? null : check.oneOf(body.category, "Category", VIOLATION_CATEGORIES);
  if (!partial || has("db_level")) fields.db_level = check.number(body.db_level, "dB level", { min: 0, max: 200 });
  if (!partial || has("confidence")) fields.confidence = check.optionalNumber(body.confidence, "Confidence", { min: 0, max: 1 });
  if (!partial || has("duration_seconds")) {
    fields.duration_seconds = check.optionalNumber(body.duration_seconds, "Duration", { min: 0, max: 86400, integer: true });
  }
  if (has("bulb_triggered")) fields.bulb_triggered = check.boolean(body.bulb_triggered, "Bulb triggered");
  else if (!partial) fields.bulb_triggered = false;
  if (has("status")) fields.status = check.oneOf(body.status, "Status", INCIDENT_STATUSES);
  else if (!partial) fields.status = "CONFIRMED";
  if (has("notes")) fields.notes = check.optionalText(body.notes, "Notes", { max: 1000 });
  else if (!partial) fields.notes = "";
  if (has("occurred_at")) fields.occurred_at = check.optionalDateTime(body.occurred_at, "Occurred at") ?? undefined;
  if (has("peak_db")) fields.peak_db = check.optionalNumber(body.peak_db, "Peak dB", { min: 0, max: 200 });
  if (has("top_class")) fields.top_class = check.optionalText(body.top_class, "Top class", { max: 100, fallback: null });
  if (has("filter_reason")) fields.filter_reason = blank("filter_reason") ? null : check.oneOf(body.filter_reason, "Filter reason", FILTER_REASONS);
  if (!partial && fields.status === "CONFIRMED") assertViolationCategory(fields.category);
  return fields;
}

function assertViolationCategory(category) {
  if (!category) throw badRequest("Choose a category for a confirmed incident.");
  if (!VIOLATION_CATEGORIES.includes(category)) {
    throw badRequest(`A confirmed violation must be one of: ${VIOLATION_CATEGORIES.join(", ")}.`);
  }
}

export async function listIncidents(query = {}) {
  const rows = await incidentsModel.findAll({
    table_id: check.optionalId(query.table_id, "table_id"),
    ...check.dateRange(query)
  });
  return rows.map(serializeIncident);
}

export async function getIncident(id) {
  const row = await incidentsModel.findById(check.id(id, "Incident id"));
  if (!row) throw notFound("Incident not found.");
  return serializeIncident(row);
}

async function persistIncident(body, { occupantAt, recordDecision } = {}) {
  const tableId = check.id(body.table_id, "Table");
  const fields = readIncidentFields(body, { partial: false });

  if (!recordDecision && !await tablesModel.findById(tableId)) throw notFound("Table not found.");

  // No occupant given: blame whoever sat at the table at `occupantAt` (the
  // confirmation engine passes the streak start), or right now.
  let occupantId = check.optionalId(body.occupant_id, "Occupant");
  if (occupantId) {
    if (!await occupantsModel.findById(occupantId)) throw notFound("Occupant not found.");
  } else if (occupantAt) {
    occupantId = (await tableAssignmentsModel.activeAt(tableId, occupantAt))?.occupant_id ?? null;
  } else {
    occupantId = (await tableAssignmentsModel.activeForTable(tableId))?.occupant_id ?? null;
  }

  return withTransaction(async client => {
    // Lock the occupant first (before the insert) so two incidents for the
    // same person wait for each other instead of deadlocking.
    if (occupantId) await occupantsModel.findByIdForUpdate(occupantId, client);
    const incident = await incidentsModel.create(
      {
        ...fields,
        table_id: tableId,
        occupant_id: occupantId,
        occurred_at: fields.occurred_at || new Date().toISOString(),
        automatic_streak_started_at: recordDecision ? occupantAt : null
      },
      client
    );
    if (!incident) {
      const existing = await incidentsModel.findAutomatic(tableId, occupantAt, client);
      if (!existing) throw new Error("Automatic incident disappeared during persistence.");
      return { incident: serializeIncident(existing), inserted: false };
    }
    await recordViolationIfApplicable(incident, client);
    if (recordDecision) await recordDecision(incident, client);
    return { incident: serializeIncident(await incidentsModel.findById(incident.id, client)), inserted: true };
  });
}

/** Manual incidents keep their own identity and validate the table. */
export async function createIncident(body = {}) {
  return (await persistIncident(body)).incident;
}

/** Keep the incident, strike, and sensor decision in one retriable transaction. */
export function createAutomaticIncident(body, { startedAt, recordDecision }) {
  return retryPersistence(() => persistIncident(body, { occupantAt: startedAt, recordDecision }), { idempotent: true });
}

/** Update the sound metadata for an existing automatic violation and record any newly eligible strike. */
export async function updateAutomaticSoundLabel(id, label) {
  const changed = await withTransaction(async client => {
    const existing = await incidentsModel.findById(id, client);
    if (!existing || existing.status !== "CONFIRMED" || !existing.automatic_streak_started_at) return false;
    if (existing.occupant_id) await occupantsModel.findByIdForUpdate(existing.occupant_id, client);
    const updated = await incidentsModel.updateAutomaticSoundLabel(id, label, client);
    if (!updated) return false;
    await recordViolationIfApplicable(updated, client);
    return true;
  });
  return changed ? getIncident(id) : null;
}

/**
 * Editing the status also adds or removes the matching violation. Leaving
 * CONFIRMED deletes the violation and recounts the ban; becoming CONFIRMED
 * (e.g. "Confirm as violation" on a filtered incident) needs a violation
 * category and then goes through the normal strike rules.
 */
export async function updateIncident(id, body = {}) {
  const incidentId = check.id(id, "Incident id");

  await mutateIncidentInNodeQueue(incidentId, async (existing, client) => {
    const fields = readIncidentFields(body, { partial: true });
    const nextStatus = fields.status ?? existing.status;
    if (nextStatus === "CONFIRMED" && (existing.status !== "CONFIRMED" || fields.category !== undefined)) {
      if (fields.category === null || (!fields.category && !existing.category)) throw badRequest("Choose a category to confirm this incident.");
      assertViolationCategory(fields.category ?? existing.category);
    }
    if (existing.occupant_id) await occupantsModel.findByIdForUpdate(existing.occupant_id, client);
    const updated = await incidentsModel.update(incidentId, fields, client);
    if (fields.category !== undefined || updated.status !== existing.status) {
      await clearLabelPending(existing.table_id, incidentId, client);
    }
    if (existing.status === "CONFIRMED" && updated.status !== "CONFIRMED") {
      await removeViolationForIncident(incidentId, client);
      return revokeIncidentBulb(incidentId, client);
    }
    if (updated.status === "CONFIRMED" && (existing.status !== "CONFIRMED" || updated.category !== existing.category)) {
      await recordViolationIfApplicable(updated, client);
    }
    return null;
  });

  return getIncident(incidentId);
}

/** Deleting a CONFIRMED incident also recounts the occupant's ban. */
export async function deleteIncident(id) {
  const incidentId = check.id(id, "Incident id");
  await mutateIncidentInNodeQueue(incidentId, async (existing, client) => {
    if (existing.occupant_id) await occupantsModel.findByIdForUpdate(existing.occupant_id, client);
    const revoked = await revokeIncidentBulb(incidentId, client);
    await removeViolationForIncident(incidentId, client);
    await incidentsModel.remove(incidentId, client);
    return revoked;
  });
}

// Serialize admin changes with telemetry and late labels. Publish only after
// the incident change and revocation commit, before more telemetry can run.
async function mutateIncidentInNodeQueue(incidentId, mutate) {
  const initial = await incidentsModel.findById(incidentId);
  if (!initial) throw notFound("Incident not found.");
  await runInNodeQueue(initial.sensor_node_id, async () => {
    const revoked = await withTransaction(async client => {
      const existing = await incidentsModel.findById(incidentId, client);
      if (!existing) throw notFound("Incident not found.");
      return mutate(existing, client);
    });
    if (!revoked) return;
    const table = revoked.table_config;
    if (revoked.applied_led_config_version != null &&
        Number(revoked.applied_led_config_version) === Number(table.led_config_version)) {
      publishCriticalState(table.sensor_node_id, false);
    } else {
      const level = revoked.current_db == null ? null : Number(revoked.current_db);
      publishLedState(table.sensor_node_id, { ...computeLedCounts(level, table), critical: false });
    }
    queueTableUpdate(table);
  });
}
