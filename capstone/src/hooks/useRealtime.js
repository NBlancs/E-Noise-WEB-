import { useEffect, useRef } from "react";
import { useRealtimeConnection } from "../context/RealtimeContext";

// Real-time data for a page, over the tab's ONE shared WebSocket
// (context/RealtimeContext.jsx, mounted in AppLayout).
//
// Two ways to consume the pushed events:
// - onEvent(msg): the page merges the payload into its own state (no
//   request made). The live pages and the sidebar use this: with 7 tables
//   sending a reading every second, re-fetching on each message was 7 full
//   requests per second.
// - without onEvent: every event triggers a debounced re-fetch.
//
// In both modes, fetcher() runs when the page opens and whenever the socket
// (re)connects, every `refreshInterval` ms while connected (to refresh
// derived numbers such as 24 h stats and charts), and every `interval` ms
// while the socket is down (polling fallback).
export function useRealtime({ fetcher, onData, onEvent, interval = 5000, refreshInterval = 60000, enabled = true }) {
  const savedFetcher = useRef(fetcher);
  const savedOnData = useRef(onData);
  const savedOnEvent = useRef(onEvent);
  savedFetcher.current = fetcher;
  savedOnData.current = onData;
  savedOnEvent.current = onEvent;

  const live = useRealtimeConnection();
  const connected = Boolean(live?.connected);
  const subscribe = live?.subscribe;

  // Pushed events.
  useEffect(() => {
    if (!enabled || !subscribe) return undefined;
    let debounceTimer = null;
    const unsubscribe = subscribe(msg => {
      if (savedOnEvent.current) return savedOnEvent.current(msg);
      // Coalesce bursts (several tables updating in the same second).
      clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => refetch(savedFetcher, savedOnData, () => false), 250);
    });
    return () => {
      unsubscribe();
      clearTimeout(debounceTimer);
    };
  }, [enabled, subscribe]);

  // Fetch now (page opened, socket connected or dropped), then refresh slowly
  // while connected, or poll while the socket is down.
  useEffect(() => {
    if (!enabled || !savedFetcher.current) return undefined;
    let cancelled = false;
    const run = () => refetch(savedFetcher, savedOnData, () => cancelled);
    run();
    const every = connected ? refreshInterval : interval;
    const id = every ? setInterval(run, every) : null;
    return () => {
      cancelled = true;
      if (id) clearInterval(id);
    };
  }, [enabled, connected, interval, refreshInterval]);

  return { connected: enabled && connected };
}

async function refetch(savedFetcher, savedOnData, isCancelled) {
  try {
    const data = await savedFetcher.current();
    if (!isCancelled() && data !== undefined) savedOnData.current?.(data);
  } catch {
    /* transient failure -- stay silent, the next tick or event tries again */
  }
}

// Merge helpers for setData(prev => ...). They return undefined when nothing
// is loaded yet, which keeps the current state (the fetch on connect fills it).

/** Replaces one table in a { tables: [...] } payload (or appends a new one). */
export function mergeTable(data, table) {
  if (!data?.tables) return undefined;
  const index = data.tables.findIndex(t => t.id === table.id);
  if (index === -1) return { ...data, tables: [...data.tables, table].sort((a, b) => a.table_number - b.table_number) };
  const tables = data.tables.slice();
  tables[index] = table;
  return { ...data, tables };
}

/** Adds a new incident to the front of a { incidents: [...] } payload. */
export function prependIncident(data, incident) {
  if (!data?.incidents) return undefined;
  if (data.incidents.some(i => i.id === incident.id)) return data;
  return { ...data, incidents: [incident, ...data.incidents] };
}

/** An incident changed (a late label decided it): replace it, or add it if new. */
export function upsertIncident(data, incident) {
  if (!data?.incidents) return undefined;
  const index = data.incidents.findIndex(i => i.id === incident.id);
  if (index === -1) return { ...data, incidents: [incident, ...data.incidents] };
  const incidents = data.incidents.slice();
  incidents[index] = incident;
  return { ...data, incidents };
}
