import { serializeTable } from "../services/tablesService.js";
import { monotonicNow, traceDashboard } from "../services/latencyTrace.js";
import { broadcastTableUpdate, hasDashboardClients } from "./wsServer.js";

// One in-flight snapshot and at most one queued refresh per registered
// table. MQTT state and incident writes stay in the node's ordered queue.
const pending = new Map();
let scheduled = false;

async function drainTableUpdates() {
  while (pending.size) {
    const [id, { table, trace, queuedAt }] = pending.entries().next().value;
    pending.delete(id);
    if (!hasDashboardClients()) continue;
    try {
      await traceDashboard(trace, queuedAt, async publish => {
        const snapshot = await serializeTable(table);
        publish(() => broadcastTableUpdate(snapshot));
      });
    } catch (err) {
      console.warn(`[dashboard] Could not publish table ${id}: ${err.message}`);
    }
  }
  scheduled = false;
}

export function queueTableUpdate(table, trace) {
  if (!hasDashboardClients()) return;
  pending.set(table.id, { table, trace, queuedAt: trace ? monotonicNow() : null });
  if (!scheduled) {
    scheduled = true;
    setImmediate(drainTableUpdates);
  }
}
