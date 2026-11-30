import { Suspense, useEffect, useState } from "react";
import { Link, Outlet, useLocation } from "react-router-dom";
import { Sidebar } from "./Sidebar";
import { LoadingState } from "../common/UiStates";
import { useTables } from "../../hooks/useTables";
import { mergeTable, useRealtime } from "../../hooks/useRealtime";
import { RealtimeProvider } from "../../context/RealtimeContext";
import { tablesApi } from "../../services/tables";
import { formatTimeAgo, tableLabel } from "../../utils/formatting";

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
  const tables = data?.tables ?? [];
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
        <div className="sb-name">E-Noise</div>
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
// to OFFLINE on purpose are left out.
export function OfflineNodesAlert({ tables }) {
  const offline = tables.filter(t => !t.is_online && t.configured_status !== "OFFLINE");
  if (!offline.length) return null;
  const all = offline.length === tables.filter(t => t.configured_status !== "OFFLINE").length;
  return (
    <div className="alert alert-offline" role="alert">
      <i className="ti ti-plug-connected-x" aria-hidden="true" />
      <div className="grow">
        <strong>
          {all ? "No sensor node is online." : `${offline.length} sensor node${offline.length === 1 ? " is" : "s are"} offline.`}
        </strong>{" "}
        Readings, LEDs and incidents stop for {offline.length === 1 ? "this table" : "these tables"} until the node reconnects.
        <ul className="offline-list">
          {offline.map(t => (
            <li key={t.id}>
              <Link to={`/tables/${t.id}`}>{tableLabel(t)}</Link> <span className="mono">{t.sensor_node_id}</span>{" "}
              <span className="muted-small">{t.sensor_status?.last_seen ? `last reading ${formatTimeAgo(t.sensor_status.last_seen)}` : "no reading yet"}</span>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
