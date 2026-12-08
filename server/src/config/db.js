import pg from "pg";
import { env } from "./env.js";
import { pgConfig } from "./dbConfig.js";
import { timeDatabase } from "../services/latencyTrace.js";

const { Pool } = pg;

if (!env.databaseUrl) {
  console.warn(
    "[db] DATABASE_URL is not set. Set it in server/.env, e.g.\n" +
      "     DATABASE_URL=postgresql://user:password@localhost:5432/enoise\n" +
      "     The server will fail on the first query until this is set."
  );
}

export const pool = new Pool({
  ...pgConfig(env.databaseUrl, env.nodeEnv),
  // Small pool: one study hub, a handful of admins. Neon free also limits connections.
  max: 10,
  idleTimeoutMillis: 30000,
  // Give up on a new connection after 10 s instead of waiting for the
  // operating system's TCP timeout. A sleeping Neon database wakes in ~1-5 s.
  connectionTimeoutMillis: 10000
});

pool.on("error", err => {
  // Errors on idle clients (e.g. dropped connections) must not crash the process.
  console.error("[db] Unexpected error on idle client:", err.message);
});

/** Run a single parameterized query against the pool. */
export function query(text, params) {
  return timeDatabase(text, () => pool.query(text, params));
}

/**
 * For model functions that take an optional `client`: inside a transaction
 * (withTransaction) they must use that client, otherwise the pool.
 */
export function runnerFor(client) {
  if (!client) return { query };
  return { query: (text, params) => timeDatabase(text, () => client.query(text, params)) };
}

/**
 * Run `fn` inside a single client with an open transaction, committing on
 * success and rolling back on any thrown error. Use this whenever a
 * request needs more than one write to stay atomic (e.g. incident +
 * violation + occupant ban).
 */
export async function withTransaction(fn) {
  const client = await timeDatabase("POOL_CONNECT", () => pool.connect());
  const runner = runnerFor(client);
  let rollbackError;
  try {
    await runner.query("BEGIN");
    const result = await fn(client);
    await runner.query("COMMIT");
    return result;
  } catch (err) {
    try {
      await runner.query("ROLLBACK");
    } catch (rollbackFailure) {
      rollbackError = rollbackFailure;
    }
    throw err;
  } finally {
    client.release(rollbackError);
  }
}
