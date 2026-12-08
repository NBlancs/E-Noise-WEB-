import { Suspense, useEffect, useState } from "react";
import { Link, Outlet, useLocation } from "react-router-dom";
import { Sidebar } from "./Sidebar";
import { LoadingState } from "../common/UiStates";
import { useTables } from "../../hooks/useTables";
import { mergeTable, useRealtime } from "../../hooks/useRealtime";
import { RealtimeProvider } from "../../context/RealtimeContext";
import { tablesApi } from "../../services/tables";
import { formatTimeAgo, tableLabel } from "../../utils/formatting";
import { useDemoTables } from "../../demo/demoMode";
import { BrandMark } from "../brand/Brand";

const NO_TABLES = [];
const ALERT_HIDDEN_KEY = "enoise_offline_alert_hidden";

// Shell for every admin page: sidebar + page content. On phones and
// tablets the sidebar is hidden behind a menu button in the top bar.
// It owns the tab's single WebSocket (RealtimeProvider); the pages share it.
export function AppLayout() {
  return (
    <RealtimeProvider>
      <AppShell />
    </RealtimeProvider>
  );
}

function AppShell() {
  const tablesQuery = useTables();
  const { data } = tablesQuery;
  // Keep the "X of N online" count and the offline alert fresh: live
  // table:update events are merged in (no request per reading); a full
  // refresh once a minute, or every 30 s while the WebSocket is down.
  useRealtime({
    fetcher: tablesApi.list,
    onData: tablesQuery.setData,
    onEvent: msg => {
      if (msg.type === "table:update") tablesQuery.setData(prev => mergeTable(prev, msg.table));
    },
    interval: 30000
  });
  // Demo mode (off by default) fills Tables 3-7; they then count as online,
  // so the offline alert only counts real nodes (Tables 1-2).
  const tables = useDemoTables(data?.tables ?? NO_TABLES);
  const online = tables.filter(t => t.is_online).length;
  const [menuOpen, setMenuOpen] = useState(false);
  const location = useLocation();

  // Close the menu after navigating, and with the Escape key.
  useEffect(() => setMenuOpen(false), [location.pathname]);
  useEffect(() => {
    if (!menuOpen) return undefined;
    const onKey = event => { if (event.key === "Escape") setMenuOpen(false); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [menuOpen]);

  return (
    <div className={`layout ${menuOpen ? "menu-open" : ""}`}>
      <header className="mobile-bar">
        <button type="button" className="btn btn-icon btn-ghost" onClick={() => setMenuOpen(true)} aria-label="Open menu" aria-expanded={menuOpen} aria-controls="app-sidebar">
          <i className="ti ti-menu-2 icon-lg" />
        </button>
        <div className="grow"><BrandMark compact /></div>
        <span className={`badge ${tables.length && online < tables.length ? "badge-warn" : "badge-neu"}`}>{tables.length ? `${online}/${tables.length} online` : "--"}</span>
      </header>

      <Sidebar id="app-sidebar" tablesOnline={online} tablesTotal={tables.length} onClose={() => setMenuOpen(false)} />
      <div className="sidebar-backdrop" onClick={() => setMenuOpen(false)} aria-hidden="true" />

      <main className="main">
        <OfflineNodesAlert tables={tables} />
        <Suspense fallback={<LoadingState label="Loading page..." />}>
          <Outlet />
        </Suspense>
      </main>
    </div>
  );
}

// Visible on every admin page while a sensor node is offline (no reading for
// SENSOR_STALE_SECONDS, 30 s, or its Last Will arrived). Tables an admin set
// to OFFLINE on purpose are left out. It can be hidden (remembered in this
// browser); a small chip then brings it back.
export function OfflineNodesAlert({ tables }) {
  const [hidden, setHidden] = useState(() => readFlag(ALERT_HIDDEN_KEY));
  const [open, setOpen] = useState(false);
  const watched = tables.filter(t => t.configured_status !== "OFFLINE");
  const offline = watched.filter(t => !t.is_online);
  if (!offline.length) return null;
  const count = `${offline.length} sensor node${offline.length === 1 ? "" : "s"} offline`;
  const hide = value => {
    setHidden(value);
    writeFlag(ALERT_HIDDEN_KEY, value);
  };

  if (hidden) {
    return (
      <div className="offline-chip-row">
        <button type="button" className="offline-chip" onClick={() => hide(false)}>
          <i className="ti ti-plug-connected-x" aria-hidden="true" /> {count} <span className="offline-chip-show">Show</span>
        </button>
      </div>
    );
  }

  return (
    <div className="alert alert-offline" role="alert">
      <i className="ti ti-plug-connected-x" aria-hidden="true" />
      <div className="grow">
        <div>
          <strong>{offline.length === watched.length ? "No sensor nodes online." : `${count}.`}</strong>{" "}
          Readings pause until {offline.length === watched.length ? "a node reconnects" : offline.length === 1 ? "it reconnects" : "they reconnect"}.
        </div>
        {open && (
          <ul className="offline-list" id="offline-list">
            {offline.map(t => (
              <li key={t.id}>
                <Link to={`/tables/${t.id}`}>{tableLabel(t)}</Link> <span className="mono">{t.sensor_node_id}</span>{" "}
                <span className="muted-small">{t.sensor_status?.last_seen ? `last seen ${formatTimeAgo(t.sensor_status.last_seen)}` : "no reading yet"}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
      <button type="button" className="btn btn-sm btn-ghost alert-offline-btn" onClick={() => setOpen(o => !o)} aria-expanded={open} aria-controls="offline-list">
        {open ? "Less" : "Details"}
      </button>
      <button type="button" className="icon-close alert-offline-x" onClick={() => hide(true)} aria-label="Hide alert" title="Hide">
        <i className="ti ti-x" />
      </button>
    </div>
  );
}

function readFlag(key) {
  try {
    return localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
}

function writeFlag(key, value) {
  try {
    if (value) localStorage.setItem(key, "1");
    else localStorage.removeItem(key);
  } catch {
    /* storage unavailable: the choice lasts until reload */
  }
}
