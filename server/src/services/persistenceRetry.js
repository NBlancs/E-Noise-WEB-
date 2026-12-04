import { setTimeout as delay } from "node:timers/promises";

const rolledBack = new Set(["40001", "40P01"]);
const connectionErrors = new Set([
  "57P01", "57P02", "57P03", "ECONNRESET", "EPIPE", "ETIMEDOUT", "ECONNREFUSED"
]);
const driverDisconnects = new Set([
  "Connection terminated", "Connection terminated unexpectedly",
  "Connection terminated due to connection timeout", "timeout exceeded when trying to connect"
]);

// A connection may be lost after PostgreSQL commits. Only retry that class
// of error when the write has a stable database key or a guarded transition.
export async function retryPersistence(run, { idempotent = false } = {}) {
  for (const delayMs of [25, 50]) {
    try {
      return await run();
    } catch (err) {
      const connectionFailed = err.code?.startsWith("08") ||
        connectionErrors.has(err.code) || driverDisconnects.has(err.message);
      if (!rolledBack.has(err.code) && !(idempotent && connectionFailed)) throw err;
      await delay(delayMs);
    }
  }
  return run();
}
