import { useEffect, useRef, useState } from "react";
import { Topbar } from "../components/layout/Topbar";
import { AsyncSection, EmptyState } from "../components/common/UiStates";
import { useTables } from "../hooks/useTables";
import { useRealtime, mergeTable } from "../hooks/useRealtime";
import { tablesApi } from "../services/tables";
import { formatDb, formatPercent, formatTime, levelLabel, tableLabel, DB_UNIT } from "../utils/formatting";
import { useDemoTables } from "../demo/demoMode";

const NO_TABLES = [];

// Live event stream. Every entry is a reading from the API (or, in demo
// mode, a sample reading marked "Demo"): a new entry is added only when a
// table's level actually changes. WebSocket
// events are merged into the list; nothing is re-fetched per reading.
export default function RealTimeFeed() {
  const tablesQuery = useTables();
  const [events, setEvents] = useState([]);
  const [paused, setPaused] = useState(false);
  const lastLevels = useRef({});
  const lastStatus = useRef({});
  const demoIds = useRef(new Set());

  const addEvents = list => {
    const now = new Date();
    // While demo mode fills a table, its (offline) real data is not streamed.
    list = list.filter(table => table.demo || !demoIds.current.has(table.id));
    // Demo rows only when the level moves noticeably, so they don't flood the stream.
    const changed = table => {
      const last = lastLevels.current[table.id];
      if (!table.demo) return last !== table.current_db;
      return last == null || Math.abs(last - table.current_db) >= 2 || lastStatus.current[table.id] !== table.status;
    };
    const fresh = list.filter(table => table.current_db != null && changed(table));
    for (const t of list) if (!t.demo || fresh.includes(t)) {
      lastLevels.current[t.id] = t.current_db;
      lastStatus.current[t.id] = t.status;
    }
    const entries = fresh.map(table => ({ id: `${table.id}-${now.getTime()}`, table, time: now }));
    if (entries.length) setEvents(prev => [...entries, ...prev].slice(0, 50));
  };

  const { connected } = useRealtime({
    enabled: !paused,
    interval: 5000,
    fetcher: () => tablesApi.list(),
    onData: data => {
      tablesQuery.setData(data);
      addEvents(data?.tables ?? []);
    },
    onEvent: msg => {
      if (msg.type !== "table:update") return;
      tablesQuery.setData(prev => mergeTable(prev, msg.table));
      addEvents([msg.table]);
    }
  });

  // Demo mode (off by default): Tables 3-7 show sample readings, and their
  // changes are added to the stream like real ones (marked "Demo").
  const tables = useDemoTables(tablesQuery.data?.tables ?? NO_TABLES);
  useEffect(() => {
    demoIds.current = new Set(tables.filter(t => t.demo).map(t => t.id));
    if (!paused) addEvents(tables.filter(t => t.demo));
    // addEvents only reads refs and sets state.
  }, [tables, paused]);

  return (
    <div className="page">
      <Topbar title="Real-Time Feed" subtitle="Live readings from all tables">
        <span className={`badge ${paused ? "badge-neu" : connected ? "badge-safe" : "badge-warn"}`}>
          <i className={`ti ${paused ? "ti-player-pause" : connected ? "ti-plug-connected" : "ti-refresh"}`} />
          {paused ? "Paused" : connected ? "Live" : "Reconnecting"}
        </span>
        <button type="button" className={`btn ${paused ? "btn-primary" : ""}`} onClick={() => setPaused(p => !p)}>
          <i className={`ti ${paused ? "ti-player-play" : "ti-player-pause"}`} /> {paused ? "Resume" : "Pause"}
        </button>
      </Topbar>

      <AsyncSection
        loading={tablesQuery.loading}
        error={tablesQuery.error}
        data={tables}
        isEmpty={d => !d.length}
        onRetry={tablesQuery.reload}
        emptyProps={{ icon: "ti-table", title: "No tables yet" }}
      >
        {data => (
          <div className="status-grid">
            {data.map(t => (
              <div key={t.id} className={`m-card ${t.led_state?.critical ? "is-violation" : ""}`}>
                <div className="m-head">
                  <div className="m-label">{tableLabel(t)}</div>
                  <span className={`badge ${t.is_online ? "badge-info" : "badge-neu"}`}>{t.is_online ? `${formatDb(t.current_db)} ${DB_UNIT}` : "Offline"}</span>
                </div>
                <div className="muted-small">
                  {t.led_state?.critical && <strong className="alert-text">VIOLATION · </strong>}
                  {t.classification || "No label yet"}
                  {t.demo && <span className="badge badge-demo badge-xs feed-demo">Demo</span>}
                </div>
              </div>
            ))}
          </div>
        )}
      </AsyncSection>

      <section className="card">
        <div className="card-header">
          <h2 className="card-title">Event stream</h2>
          {events.length > 0 && <button type="button" className="btn btn-sm" onClick={() => setEvents([])}>Clear</button>}
        </div>
        {!events.length && <EmptyState icon="ti-activity" title={paused ? "Feed paused" : "Waiting for readings..."} />}
        <div aria-live="polite">
          {events.map(ev => (
            <div className="feed-item" key={ev.id}>
              <span className={`feed-dot ${String(ev.table.status).toLowerCase()}`} aria-hidden="true" />
              <div className="feed-content">
                <div className="feed-title">
                  {tableLabel(ev.table)}: {formatDb(ev.table.current_db)} {DB_UNIT} ({levelLabel(ev.table.status)}{ev.table.led_state?.critical ? ", VIOLATION" : ""})
                  {ev.table.demo && <span className="badge badge-demo badge-xs feed-demo">Demo</span>}
                </div>
                <div className="feed-desc">
                  {ev.table.classification || "No label yet"}{ev.table.classification && ev.table.confidence != null ? ` · ${formatPercent(ev.table.confidence)}%` : ""}
                </div>
              </div>
              <div className="feed-time">{formatTime(ev.time)}</div>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
