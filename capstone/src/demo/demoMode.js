import { useEffect, useMemo, useSyncExternalStore } from "react";
import { applyDemo, createSimulation, demoConfigs, stepSimulation, TICK_MS } from "./simulator";

// Demo mode: fills Tables 3-7 (NODE-003..NODE-007) with sample readings in
// this browser only. OFF by default. Turn it on with the switch on the
// Table Configuration page, or build with VITE_DEMO_MODE=true to make ON
// the default. Nothing is sent to the server or saved in the database.

const STORAGE_KEY = "enoise_demo_mode";
const ENV_DEFAULT = String(import.meta.env?.VITE_DEMO_MODE ?? "").trim().toLowerCase() === "true";

function readEnabled() {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    if (stored === "on") return true;
    if (stored === "off") return false;
  } catch {
    /* storage unavailable: use the build default */
  }
  return ENV_DEFAULT;
}

const listeners = new Set();
let configs = {};
let timer = null;
let snapshot = { enabled: readEnabled(), sim: null };

function emit() {
  for (const listener of listeners) listener();
}

function syncTimer() {
  const shouldRun = snapshot.enabled && listeners.size > 0;
  if (shouldRun && !timer) {
    if (!snapshot.sim) snapshot = { ...snapshot, sim: stepSimulation(createSimulation(), Date.now(), configs) };
    timer = setInterval(() => {
      snapshot = { ...snapshot, sim: stepSimulation(snapshot.sim, Date.now(), configs) };
      emit();
    }, TICK_MS);
  } else if (!shouldRun && timer) {
    clearInterval(timer);
    timer = null;
  }
}

function subscribe(listener) {
  listeners.add(listener);
  syncTimer();
  return () => {
    listeners.delete(listener);
    syncTimer();
  };
}

const getSnapshot = () => snapshot;

export function setDemoEnabled(enabled) {
  try {
    localStorage.setItem(STORAGE_KEY, enabled ? "on" : "off");
  } catch {
    /* the switch still works until the page is reloaded */
  }
  snapshot = { enabled, sim: enabled ? snapshot.sim : null };
  syncTimer();
  emit();
}

/** true while demo mode is on (re-renders when it changes). */
export function useDemoEnabled() {
  return useSyncExternalStore(subscribe, getSnapshot).enabled;
}

/** The tables with demo readings filled in (unchanged when demo mode is off). */
export function useDemoTables(tables) {
  const { enabled, sim } = useSyncExternalStore(subscribe, getSnapshot);
  useEffect(() => {
    if (enabled && Array.isArray(tables)) configs = { ...configs, ...demoConfigs(tables) };
  }, [enabled, tables]);
  return useMemo(() => (enabled && sim ? applyDemo(tables, sim) : tables), [enabled, sim, tables]);
}

/** One table (Table Monitoring detail). */
export function useDemoTable(table) {
  const list = useMemo(() => (table ? [table] : []), [table]);
  return useDemoTables(list)[0] ?? table;
}
