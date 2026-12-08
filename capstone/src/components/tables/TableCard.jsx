import { Link } from "react-router-dom";
import { LedArray } from "./LedArray";
import { ClassificationChip } from "./ClassificationChip";
import { ConfirmationProgress } from "./ConfirmationProgress";
import { secondsSince, useTick } from "../../hooks/useTick";
import { formatDateTime, formatDb, formatTimeAgo, levelLabel, tableLabel, DB_UNIT } from "../../utils/formatting";
import { STALE_AFTER_SECONDS } from "../../constants";

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

export const STATUS_BADGE = { SAFE: "badge-safe", WARNING: "badge-warn", CRITICAL: "badge-crit" };

// One table on the Live Overview page.
export function TableCard({ table }) {
  const now = useTick();
  const status = table.status || "SAFE";
  // Loud = at/above the table's critical threshold right now (any sound).
  // Violation = a confirmed violation lit the critical bulb.
  const loud = status === "CRITICAL";
  const violation = Boolean(table.led_state?.critical);
  const silentFor = secondsSince(table.sensor_status?.last_seen, now);
  // Online according to the server, but nothing for a few seconds.
  const stale = table.is_online && silentFor != null && silentFor >= STALE_AFTER_SECONDS;

  return (
    <Link to={`/tables/${table.id}`} className={`table-card ${loud ? "is-critical" : ""} ${violation ? "is-violation" : ""}`}>
      <div className="zone-hdr">
        <div>
          <div className="zone-name">{tableLabel(table)}</div>
          <div className="zone-node">
            {table.sensor_node_id}
            {table.demo && <span className="badge badge-demo badge-xs">Demo data</span>}
          </div>
        </div>
        <div className="row-inline">
          {violation && <span className="badge badge-crit"><i className="ti ti-alert-octagon" aria-hidden="true" /> VIOLATION</span>}
          <span className={`badge ${table.is_online ? STATUS_BADGE[status] : "badge-neu"}`}>{table.is_online ? levelLabel(status) : "OFFLINE"}</span>
        </div>
      </div>

      {table.is_monitoring && <ConfirmationProgress table={table} compact />}

      <div className="db-readout">
        <div className={`db-val ${loud ? "crit-col" : ""} ${stale ? "is-stale" : ""}`}>{formatDb(table.current_db)}</div>
        <div className="db-lbl">
          {!table.is_online
            ? `${DB_UNIT} · last seen ${formatTimeAgo(table.sensor_status?.last_seen)}`
            : stale
              ? `${DB_UNIT} · no data for ${silentFor} s`
              : `${DB_UNIT} · live`}
        </div>
      </div>

      <LedArray ledState={table.led_state} stale={stale || !table.is_online} />

      <div className="table-card-stats">
        <span><span className="mini-label">24h avg</span> {formatDb(table.avg_db)}</span>
        <span><span className="mini-label">24h peak</span> {formatDb(table.peak_db)}</span>
      </div>

      <ClassificationChip classification={table.classification} confidence={table.confidence} critical={loud} />

      <div className="table-card-footer">
        <span>{table.occupant ? table.occupant.full_name : "No occupant"}</span>
        <span className={table.violation_count > 0 ? "alert-text" : ""}>{plural(table.violation_count ?? 0, "violation")}</span>
      </div>
      {table.last_incident_at && <div className="table-card-footer muted">Last incident: {formatDateTime(table.last_incident_at)}</div>}
    </Link>
  );
}
