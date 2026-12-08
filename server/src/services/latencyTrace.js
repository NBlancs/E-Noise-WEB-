import { AsyncLocalStorage } from "node:async_hooks";

const context = new AsyncLocalStorage();
export const monotonicNow = () => process.hrtime.bigint();
const milliseconds = (end, start) => end == null || start == null ? null : Number(end - start) / 1e6;

export async function traceTelemetry(identity, receivedAt, enqueuedAt, run) {
  const startedAt = monotonicNow();
  const trace = { identity, database: [], phase: "before_led" };
  try {
    return await context.run(trace, () => run(trace));
  } finally {
    const finishedAt = monotonicNow();
    console.log("[latency:backend]", JSON.stringify({
      ...identity,
      queue_ms: milliseconds(startedAt, enqueuedAt),
      receive_to_led_publish_ms: milliseconds(trace.ledPublishAt, receivedAt),
      start_to_led_publish_ms: milliseconds(trace.ledPublishAt, startedAt),
      processing_ms: milliseconds(finishedAt, startedAt),
      history_ms: milliseconds(trace.historyFinishedAt, trace.historyStartedAt),
      database: trace.database
    }));
  }
}

// Dashboard work can outlive the MQTT task. Give it a separate timing
// context, including when the worker inherited another table's context.
export async function traceDashboard(parentTrace, queuedAt, run) {
  if (!parentTrace) return context.exit(() => run(publish => publish()));
  const startedAt = monotonicNow();
  const trace = { database: [], phase: "dashboard_snapshot" };
  let snapshotReadyAt;
  let broadcastDoneAt;
  try {
    await context.run(trace, () => run(publish => {
      snapshotReadyAt = monotonicNow();
      publish();
      broadcastDoneAt = monotonicNow();
    }));
  } finally {
    console.log("[latency:dashboard]", JSON.stringify({
      ...parentTrace.identity,
      dashboard_queue_ms: milliseconds(startedAt, queuedAt),
      dashboard_serialize_ms: milliseconds(snapshotReadyAt, startedAt),
      dashboard_broadcast_ms: milliseconds(broadcastDoneAt, snapshotReadyAt),
      database: trace.database
    }));
  }
}

// Capture operation timings only inside the current telemetry task, including
// concurrent snapshot reads. Keep SQL text and parameters out of the logs.
export function timeDatabase(statement, run) {
  const trace = context.getStore();
  if (!trace) return run();
  const phase = trace.phase;
  const operation = /^\s*(\w+)/.exec(statement)?.[1].toUpperCase() ?? "QUERY";
  const startedAt = monotonicNow();
  return run().finally(() => {
    trace.database.push({ phase, operation, ms: milliseconds(monotonicNow(), startedAt) });
  });
}
