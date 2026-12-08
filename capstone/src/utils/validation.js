// Same rules as the server (server/src/utils/validate.js), so users see
// problems before sending the form. The server still checks everything.

export function isValidEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value || "").trim());
}

export function passwordIssue(value) {
  if (!value || value.length < 8) return "Password must be at least 8 characters.";
  if (new TextEncoder().encode(value).length > 72) return "Password must be 72 bytes or fewer.";
  return null;
}

// Contact numbers: "+63" followed by exactly 10 digits (server: phContact).
export const PH_PREFIX = "+63";

/**
 * The 10 digits after +63 from a typed, pasted or saved number
 * ("+63 917 123 4567", "639171234567", "09171234567", "9171234567"),
 * or null if it isn't a full number.
 */
export function phDigits(value) {
  const match = /^(?:\+63|63|0)?(\d{10})$/.exec(String(value ?? "").replace(/[\s()-]/g, ""));
  return match ? match[1] : null;
}

/** What the digits box keeps from what was typed or pasted: at most 10 digits. */
export function phDigitsInput(value) {
  return phDigits(value) ?? String(value ?? "").replace(/\D/g, "").slice(0, 10);
}

export function phContactIssue(digits) {
  if (!digits) return null;
  return /^\d{10}$/.test(digits) ? null : "Enter exactly 10 digits after +63.";
}

/** The value sent to the server: "+63" + 10 digits, or "" for none. */
export function phContact(digits) {
  return digits ? PH_PREFIX + digits : "";
}

export function thresholdIssue(warning, critical) {
  const w = Number(warning);
  const c = Number(critical);
  if (!Number.isFinite(w) || !Number.isFinite(c)) return "Enter numeric threshold values.";
  if (w < 0 || c > 150) return "Thresholds must be between 0 and 150 dB.";
  if (w >= c) return "Warning threshold must be less than the critical threshold.";
  return null;
}

export function confirmationDurationIssue(value) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 3600) return "Confirmation duration must be a whole number from 1 to 3600 seconds.";
  return null;
}

/** Per-node calibration (docs/CALIBRATION.md): offset -40..40 dB, gain 0.5..2. */
export function calibrationIssue(offset, gain) {
  const o = Number(offset);
  const g = Number(gain);
  if (String(offset).trim() === "" || !Number.isFinite(o) || o < -40 || o > 40) return { calibration_offset_db: "Offset must be a number between -40 and 40 dB." };
  if (String(gain).trim() === "" || !Number.isFinite(g) || g < 0.5 || g > 2) return { calibration_gain: "Gain must be a number between 0.5 and 2." };
  return null;
}

export function tableNumberIssue(value) {
  const n = Number(value);
  if (value === "" || !Number.isInteger(n) || n < 1 || n > 9999) return "Table number must be a whole number from 1 to 9999.";
  return null;
}

export function sensorNodeIssue(value) {
  if (!String(value || "").trim()) return "Sensor node ID is required.";
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(String(value).trim())) return "Use only letters, numbers, - and _ (e.g. NODE-008).";
  return null;
}

export function duplicateTableIssue(tables, { tableNumber, sensorNodeId, excludeId }) {
  const clash = tables.find(
    t =>
      t.id !== excludeId &&
      (String(t.table_number) === String(tableNumber) || String(t.sensor_node_id).toLowerCase() === String(sensorNodeId).toLowerCase())
  );
  if (!clash) return null;
  return String(clash.table_number) === String(tableNumber) ? "That table number is already in use." : "That sensor node ID is already in use.";
}
