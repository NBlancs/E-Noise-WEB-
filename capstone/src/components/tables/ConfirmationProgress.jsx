import { secondsSince, useTick } from "../../hooks/useTick";

// Progress of a loud streak until the backend records its decision.
export function ConfirmationProgress({ table, compact = false }) {
  const now = useTick(500);
  const m = table.monitoring;
  if (!m) return null;

  const elapsed = Math.min(secondsSince(m.since, now) ?? 0, m.loud_seconds ?? 3600);
  const required = Number(m.required_seconds) || 0;
  const critical = Boolean(table.led_state?.critical);

  if (m.decided) {
    if (critical) return null;
    return <div className={`confirm-progress ${compact ? "compact" : ""}`}><span className="confirm-text muted">Incident recorded</span></div>;
  }

  const sustained = elapsed >= required;
  const percent = required ? Math.min(100, Math.round((elapsed / required) * 100)) : 100;
  const text = sustained ? "Awaiting confirmation" : `Loud for ${elapsed}/${required} s`;

  return (
    <div className={`confirm-progress ${compact ? "compact" : ""}`} role="status" aria-live="polite">
      <div className="confirm-bar" aria-hidden="true">
        <span className={sustained ? "checking" : ""} style={{ width: `${percent}%` }} />
      </div>
      <span className="confirm-text">
        <i className={`ti ${sustained ? "ti-ear" : "ti-clock-hour-3"}`} aria-hidden="true" /> {text}
      </span>
    </div>
  );
}
