import { query } from "../config/db.js";

// Reset links and change-password codes (migration 023). Admins and clients
// keep the same columns in their own table, so every query takes the table.
// Only these two names are ever put into the SQL text.
const TABLES = new Set(["admins", "occupants"]);

function table(name) {
  if (!TABLES.has(name)) throw new Error(`Unknown account table: ${name}`);
  return name;
}

/** Stores a new reset link (replacing any earlier one). */
export async function setResetToken(tableName, id, tokenHash, expiresAt) {
  await query(
    `UPDATE ${table(tableName)} SET password_reset_token_hash = $2, password_reset_expires_at = $3, updated_at = NOW() WHERE id = $1`,
    [id, tokenHash, expiresAt]
  );
}

export async function findByResetToken(tableName, tokenHash) {
  const { rows } = await query(
    `SELECT id, password_reset_expires_at FROM ${table(tableName)} WHERE password_reset_token_hash = $1`,
    [tokenHash]
  );
  return rows[0] || null;
}

/**
 * Sets the new password if the link is still valid, in one statement, so a
 * link can only be used once. Also drops any pending change code and signs
 * out every session. Returns the account id, or null if the link was used
 * or expired in the meantime.
 */
export async function useResetToken(tableName, tokenHash, passwordHash) {
  const { rows } = await query(
    `UPDATE ${table(tableName)}
     SET password_hash = $2, password_reset_token_hash = NULL, password_reset_expires_at = NULL,
         password_code_hash = NULL, password_code_expires_at = NULL, password_code_attempts = 0,
         token_version = token_version + 1, updated_at = NOW()
     WHERE password_reset_token_hash = $1 AND password_reset_expires_at > NOW()
     RETURNING id`,
    [tokenHash, passwordHash]
  );
  return rows[0]?.id ?? null;
}

/** Stores a new change-password code (replacing any earlier one). */
export async function setChangeCode(tableName, id, codeHash, expiresAt) {
  await query(
    `UPDATE ${table(tableName)} SET password_code_hash = $2, password_code_expires_at = $3, password_code_attempts = 0, updated_at = NOW() WHERE id = $1`,
    [id, codeHash, expiresAt]
  );
}

export async function getChangeCode(tableName, id) {
  const { rows } = await query(
    `SELECT password_code_hash, password_code_expires_at, password_code_attempts FROM ${table(tableName)} WHERE id = $1`,
    [id]
  );
  return rows[0] || null;
}

/**
 * Uses up the code if it matches, hasn't expired and hasn't had too many
 * wrong tries, in one statement (a code works once). Returns true if used.
 */
export async function useChangeCode(tableName, id, codeHash, maxAttempts) {
  const { rows } = await query(
    `UPDATE ${table(tableName)}
     SET password_code_hash = NULL, password_code_expires_at = NULL, password_code_attempts = 0, updated_at = NOW()
     WHERE id = $1 AND password_code_hash = $2 AND password_code_expires_at > NOW() AND password_code_attempts < $3
     RETURNING id`,
    [id, codeHash, maxAttempts]
  );
  return rows.length > 0;
}

export async function addWrongCodeAttempt(tableName, id) {
  await query(`UPDATE ${table(tableName)} SET password_code_attempts = password_code_attempts + 1 WHERE id = $1`, [id]);
}

/** Sets a new password and signs out every session. Returns the new token version. */
export async function setPassword(tableName, id, passwordHash) {
  const { rows } = await query(
    `UPDATE ${table(tableName)} SET password_hash = $2, token_version = token_version + 1, updated_at = NOW() WHERE id = $1 RETURNING token_version`,
    [id, passwordHash]
  );
  return rows[0]?.token_version ?? null;
}
