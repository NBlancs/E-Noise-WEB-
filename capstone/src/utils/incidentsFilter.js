import { FILTER_REASON_LABELS, INCIDENT_STATUS_LABELS } from "../constants.js";

// A later classification can move a row between categories or out of search results.
export function affectsIncidentLog({ type, incident }, tableId) {
  if (type !== "incident:created" && type !== "incident:updated") return false;
  return !tableId || String(incident.table_id) === String(tableId);
}

function formatSearchDate(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

/**
 * Returns true if every search token in `rawQuery` appears (case-insensitively)
 * in any visible field of `incident`. Keeps "table <n>" phrases together so
 * searching "table 2" does not match "Table 5" via a "2" in a timestamp or ID.
 */
export function matchesIncidentQuery(incident, rawQuery) {
  const q = String(rawQuery || "").trim().toLowerCase();
  if (!q) return true;

  const terms = (q.match(/table\s+\d+|\S+/g) || []).map(t => t.replace(/\s+/g, " "));
  const tableNum = incident.table?.table_number;
  const haystack = [
    `#${incident.id}`,
    String(incident.id ?? ""),
    tableNum != null ? `Table ${tableNum}` : "",
    incident.table?.sensor_node_id || "",
    incident.occupant?.full_name || "",
    incident.occupant?.email || "",
    incident.category || "",
    incident.top_class || "",
    incident.status || "",
    INCIDENT_STATUS_LABELS[incident.status] || "",
    incident.filter_reason || "",
    FILTER_REASON_LABELS[incident.filter_reason] || "",
    incident.notes || "",
    formatSearchDate(incident.occurred_at)
  ]
    .join(" ")
    .toLowerCase();

  return terms.every(term => haystack.includes(term));
}

/**
 * Slices `items` for a 0-based `page`, clamping `page` to the valid range so
 * deleting/moving the last row on a page never leaves an empty page.
 */
export function paginateItems(items, page, pageSize) {
  const total = items.length;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Math.min(Math.max(0, page), totalPages - 1);
  const offset = safePage * pageSize;
  return {
    items: items.slice(offset, offset + pageSize),
    page: safePage,
    offset,
    total,
    totalPages
  };
}
