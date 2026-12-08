import crypto from "crypto";
import { env } from "../config/env.js";
import * as adminsModel from "../models/adminsModel.js";
import * as clientsModel from "../models/clientsModel.js";
import * as credentials from "../models/passwordCredentialsModel.js";
import { badRequest, gone, notFound } from "../utils/errors.js";
import { generateVerificationToken, signSession } from "../utils/tokens.js";
import * as check from "../utils/validate.js";
import { hashPassword, checkPassword } from "../utils/passwords.js";
import { sendPasswordResetEmail, sendPasswordChangeCodeEmail } from "./emailService.js";

// Two ways to set a new password, the same for admins and clients:
// - Forgot password: an emailed one-time link (1 hour) opens a page that
//   sets a new password. Only for accounts that can already sign in.
// - Change password while signed in: the current password AND a 6-digit
//   code emailed to the account (10 minutes, 5 wrong tries).
// Both sign out every session of that account.

export const RESET_LINK_MINUTES = 60;
export const CHANGE_CODE_MINUTES = 10;
export const MAX_CODE_ATTEMPTS = 5;

const ROLES = {
  admin: {
    table: "admins",
    model: adminsModel,
    // Verified and not disabled: the same accounts that can sign in.
    canReset: a => a.is_verified && a.status !== "DISABLED" && Boolean(a.password_hash),
    resetUrl: token => `${env.clientUrl}/admin/reset-password?token=${token}`
  },
  client: {
    table: "occupants",
    model: clientsModel,
    // Accounts that never set a password use the setup email instead.
    canReset: c => c.email_verified && c.is_active && Boolean(c.password_hash),
    resetUrl: token => `${env.clientUrl}/client/reset-password?token=${token}`
  }
};

function role(name) {
  const r = ROLES[name];
  if (!r) throw new Error(`Unknown role: ${name}`);
  return r;
}

const hashToken = token => crypto.createHash("sha256").update(String(token)).digest("hex");
// The code is tied to the role and account, so it can't be used elsewhere.
const hashCode = (roleName, id, code) => crypto.createHmac("sha256", env.jwtSecret).update(`${roleName}:${id}:${code}`).digest("hex");
const minutesFromNow = minutes => new Date(Date.now() + minutes * 60 * 1000).toISOString();

/** Always the same answer, so it can't be used to find out who has an account. */
export async function requestPasswordReset(roleName, rawEmail) {
  const r = role(roleName);
  const generic = { message: "If that email belongs to an account, a reset link has been sent." };
  if (typeof rawEmail !== "string" || !check.EMAIL_PATTERN.test(rawEmail.trim())) return generic;

  const account = await r.model.findByEmail(rawEmail.trim());
  if (!account || !r.canReset(account)) return generic;

  const token = generateVerificationToken();
  await credentials.setResetToken(r.table, account.id, hashToken(token), minutesFromNow(RESET_LINK_MINUTES));
  try {
    await sendPasswordResetEmail({ to: account.email, resetUrl: r.resetUrl(token), minutes: RESET_LINK_MINUTES });
  } catch (err) {
    console.error(`[password] Reset email failed (${roleName}):`, err.message);
  }
  return generic;
}

async function findResetAccount(r, token) {
  if (typeof token !== "string" || !token) throw notFound("This reset link is invalid.");
  const account = await credentials.findByResetToken(r.table, hashToken(token));
  if (!account) throw notFound("This reset link is invalid.");
  if (new Date(account.password_reset_expires_at).getTime() <= Date.now()) throw gone("This reset link has expired.");
  return account;
}

/** Checks a reset link without using it up. */
export async function checkResetLink(roleName, token) {
  await findResetAccount(role(roleName), token);
  return { valid: true };
}

export async function resetPassword(roleName, body = {}) {
  const r = role(roleName);
  await findResetAccount(r, body.token);
  const newPassword = check.password(body.password);
  const id = await credentials.useResetToken(r.table, hashToken(body.token), await hashPassword(newPassword));
  // Used or expired between the check above and the update.
  if (!id) throw notFound("This reset link is invalid.");
  return { message: "Password changed. You can sign in with your new password." };
}

async function accountWithPassword(r, id, currentPassword) {
  const account = await r.model.findById(id);
  if (!account || !await checkPassword(currentPassword, account.password_hash)) {
    throw badRequest("Current password is incorrect.");
  }
  return account;
}

function checkNewPassword(body) {
  const newPassword = check.password(body.new_password, "New password");
  if (newPassword === body.current_password) throw badRequest("New password must differ from the current password.");
  return newPassword;
}

/** Step 1 of changing a password: check it, then email a code. */
export async function requestChangeCode(roleName, id, body = {}) {
  const r = role(roleName);
  const account = await accountWithPassword(r, id, body.current_password);
  if (body.new_password !== undefined) checkNewPassword(body);

  const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, "0");
  await credentials.setChangeCode(r.table, id, hashCode(roleName, id, code), minutesFromNow(CHANGE_CODE_MINUTES));
  try {
    await sendPasswordChangeCodeEmail({ to: account.email, code, minutes: CHANGE_CODE_MINUTES });
  } catch (err) {
    console.error(`[password] Code email failed (${roleName}):`, err.message);
    throw badRequest("We couldn't send the code email. Try again in a minute.");
  }
  return { message: `We emailed a 6-digit code to ${account.email}. It expires in ${CHANGE_CODE_MINUTES} minutes.`, expires_in_minutes: CHANGE_CODE_MINUTES };
}

/** Step 2: current password + new password + the emailed code. */
export async function changePassword(roleName, id, body = {}) {
  const r = role(roleName);
  await accountWithPassword(r, id, body.current_password);
  const newPassword = checkNewPassword(body);

  const code = typeof body.code === "string" ? body.code.trim() : "";
  if (!/^\d{6}$/.test(code)) throw badRequest("Enter the 6-digit code we emailed you.");
  const pending = await credentials.getChangeCode(r.table, id);
  if (!pending?.password_code_hash || new Date(pending.password_code_expires_at).getTime() <= Date.now()) {
    throw badRequest("This code has expired. Send a new code.");
  }
  if (pending.password_code_attempts >= MAX_CODE_ATTEMPTS) throw badRequest("Too many wrong codes. Send a new code.");

  if (!await credentials.useChangeCode(r.table, id, hashCode(roleName, id, code), MAX_CODE_ATTEMPTS)) {
    await credentials.addWrongCodeAttempt(r.table, id);
    throw badRequest("That code is not correct.");
  }

  // Sign out every other session; this one continues with a fresh token.
  const version = await credentials.setPassword(r.table, id, await hashPassword(newPassword));
  return { message: "Password updated. Other devices were signed out.", token: signSession(id, roleName, { version }) };
}
