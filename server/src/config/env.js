import crypto from "crypto";
import dotenv from "dotenv";
import { readThresholdDefaults } from "./thresholdDefaults.js";

dotenv.config();

const nodeEnv = process.env.NODE_ENV || "development";
const isProduction = nodeEnv === "production";

// In production the server refuses to start without these, so a bad
// deploy fails loudly instead of running with a random JWT secret, no DB, or
// localhost defaults (CORS would block the real website, and email links
// would point to localhost).
if (isProduction) {
  const missing = ["JWT_SECRET", "DATABASE_URL", "CORS_ORIGIN", "CLIENT_URL"].filter(name => !(process.env[name] || "").trim());
  if (missing.length) {
    console.error(`[config] Missing required environment variable(s) in production: ${missing.join(", ")}`);
    process.exit(1);
  }
  if (process.env.JWT_SECRET.length < 32) {
    console.error("[config] JWT_SECRET must be at least 32 characters in production.");
    process.exit(1);
  }
}

let jwtSecret = process.env.JWT_SECRET;
if (!jwtSecret) {
  jwtSecret = crypto.randomBytes(48).toString("hex");
  if (nodeEnv !== "test") {
    console.warn(
      "[config] JWT_SECRET is not set. Using a temporary secret for this run,\n" +
        "         so everyone is signed out on every restart. Set JWT_SECRET in server/.env."
    );
  }
}

// How long a sensor may stay silent before it counts as offline. Nodes
// report every second; 30 s rides out a short Wi-Fi hiccup or reconnect.
const sensorStaleSeconds = process.env.SENSOR_STALE_SECONDS ? Number(process.env.SENSOR_STALE_SECONDS) : 30;
if (!Number.isInteger(sensorStaleSeconds) || sensorStaleSeconds <= 0) {
  console.error("[config] SENSOR_STALE_SECONDS must be a positive whole number of seconds.");
  process.exit(1);
}

// Violations older than this many days are deleted by a daily cleanup, so
// strikes only count the recent past.
const violationRetentionDays = process.env.VIOLATION_RETENTION_DAYS ? Number(process.env.VIOLATION_RETENTION_DAYS) : 30;
if (!Number.isInteger(violationRetentionDays) || violationRetentionDays <= 0) {
  console.error("[config] VIOLATION_RETENTION_DAYS must be a positive whole number of days.");
  process.exit(1);
}

// Raw noise readings older than this many days are deleted every hour, to
// keep the database small (Neon free plan: 1 GB).
const noiseReadingsRetentionDays = process.env.NOISE_READINGS_RETENTION_DAYS ? Number(process.env.NOISE_READINGS_RETENTION_DAYS) : 7;
if (!Number.isInteger(noiseReadingsRetentionDays) || noiseReadingsRetentionDays <= 0) {
  console.error("[config] NOISE_READINGS_RETENTION_DAYS must be a positive whole number of days.");
  process.exit(1);
}

// ---- Violation gating (see src/utils/violationRules.js) -----------------
// Numbers here are PLACEHOLDERS to tune with recordings from the study hub,
// not measured values.
function readNumber(name, fallback, { min, max, integer = false }) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) {
    console.error(`[config] ${name} must be ${integer ? "a whole number" : "a number"} between ${min} and ${max}.`);
    process.exit(1);
  }
  return value;
}

// A label is only usable at or above this confidence (0-1); below it, it
// counts as no label (UNVERIFIED). It never decides whether an incident is
// recorded, only whether it can earn a strike.
const minConfidence = readNumber("MIN_CONFIDENCE", 0.5, { min: 0, max: 1 });
// PHONE_CONFIRMATION_SECONDS (a 4 s shortcut for phone rings) was removed:
// every incident needs the table's full confirmation_seconds.
if (process.env.PHONE_CONFIRMATION_SECONDS && nodeEnv !== "test") {
  console.warn("[config] PHONE_CONFIRMATION_SECONDS is no longer used and is ignored. Remove it from the environment.");
}
// Per-category strike cooldown in hours: a duplicate confirmed violation of
// the same category (e.g. Music -> Music) within this window is logged as
// CONFIRMED but does not earn another strike; after this cooldown expires,
// a repeat violation of that category counts as a new strike. Different
// categories are not blocked by each other. Set to 0 to disable.
const strikeCooldownHours = readNumber("STRIKE_COOLDOWN_HOURS", 2, { min: 0, max: 168 });
if (process.env.MAX_STRIKES_PER_DAY && nodeEnv !== "test") {
  console.warn("[config] MAX_STRIKES_PER_DAY is no longer used (replaced by STRIKE_COOLDOWN_HOURS) and is ignored. Remove it from the environment.");
}
// No new streak starts on a table for this long after one was decided.
const violationCooldownSeconds = readNumber("VIOLATION_COOLDOWN_SECONDS", 120, { min: 0, max: 86400, integer: true });

// Audio clip requests (telemetryService.js). A table is asked for a clip at
// most once per cooldown, only right after a fresh critical reading, and not
// while its previous clip is still on its way or being classified (that wait
// ends after the pending timeout, so a lost clip can't block requests).
const audioRequestCooldownSeconds = readNumber("AUDIO_REQUEST_COOLDOWN_SECONDS", 10, { min: 1, max: 3600 });
const audioFreshReadingSeconds = readNumber("AUDIO_FRESH_READING_SECONDS", 3, { min: 0, max: 60 });
const audioPendingTimeoutSeconds = readNumber("AUDIO_PENDING_TIMEOUT_SECONDS", 25, { min: 1, max: 3600 });

// LED band edges (src/utils/ledLogic.js). PROVISIONAL until calibration:
// green LEDs count up from this "quiet floor" to the warning threshold, and
// the 2nd red LED lights this many dB above the critical threshold.
const ledGreenFloorDb = readNumber("LED_GREEN_FLOOR_DB", 50, { min: 0, max: 150 });
const ledRedStepDb = readNumber("LED_RED_STEP_DB", 5, { min: 0, max: 50 });

// Thresholds given to NEW tables (provisional, see thresholdDefaults.js).
let thresholdDefaults;
try {
  thresholdDefaults = readThresholdDefaults();
} catch (err) {
  console.error(`[config] ${err.message}`);
  process.exit(1);
}

// ML service. Unset in production = classification off (every incident
// stays UNVERIFIED until an admin reviews it). Development defaults to a local service.
const mlServiceUrlRaw = (process.env.ML_SERVICE_URL || "").trim();
const mlApiKey = process.env.ML_API_KEY || "";
if (isProduction && mlServiceUrlRaw && !mlApiKey) {
  console.error("[config] ML_SERVICE_URL is set but ML_API_KEY is empty. Set ML_API_KEY (same value as the ML service) in production.");
  process.exit(1);
}
const mlServiceUrl = (mlServiceUrlRaw || (isProduction ? "" : "http://localhost:8001")).replace(/\/+$/, "") || null;

const corsOrigins = (process.env.CORS_ORIGIN || "http://localhost:5173")
  .split(",")
  .map(origin => origin.trim())
  .filter(Boolean);

export const env = {
  port: Number(process.env.PORT) || 5000,
  nodeEnv,
  isProduction,
  corsOrigins,
  jwtSecret,
  jwtExpiresIn: process.env.JWT_EXPIRES_IN || "7d",
  // Admin sessions are shorter (and can be revoked, see token_version).
  adminJwtExpiresIn: process.env.ADMIN_JWT_EXPIRES_IN || "1d",
  clientUrl: (process.env.CLIENT_URL || "http://localhost:5173").replace(/\/+$/, ""),
  databaseUrl: process.env.DATABASE_URL || null,
  // Admin registration needs this code. If it is empty, nobody can register
  // as an admin through the website (use `npm run db:seed` or ask an admin).
  adminSignupCode: process.env.ADMIN_SIGNUP_CODE || "",
  email: {
    // "brevo" (HTTP API, works on Render free), "smtp" (local dev), or
    // empty = print emails to the console.
    provider: (process.env.EMAIL_PROVIDER || "").toLowerCase(),
    from: process.env.EMAIL_FROM || "Project E-Noise <no-reply@example.com>",
    brevoApiKey: process.env.BREVO_API_KEY || null
  },
  smtp: {
    host: process.env.SMTP_HOST || null,
    port: Number(process.env.SMTP_PORT) || 587,
    user: process.env.SMTP_USER || null,
    pass: process.env.SMTP_PASS || null
  },
  hivemq: {
    host: process.env.HIVEMQ_HOST || null,
    port: Number(process.env.HIVEMQ_PORT) || 8883,
    username: process.env.HIVEMQ_USERNAME || null,
    password: process.env.HIVEMQ_PASSWORD || null,
    // "mqtts" (TLS, HiveMQ Cloud) or "mqtt" for a local plain broker.
    protocol: process.env.MQTT_PROTOCOL || "mqtts"
  },
  sensorStaleSeconds,
  violationRetentionDays,
  noiseReadingsRetentionDays,
  mlServiceUrl,
  mlApiKey,
  minConfidence,
  strikeCooldownHours,
  violationCooldownSeconds,
  audioRequestCooldownSeconds,
  audioFreshReadingSeconds,
  audioPendingTimeoutSeconds,
  ledGreenFloorDb,
  ledRedStepDb,
  defaultWarningThreshold: thresholdDefaults.warning,
  defaultCriticalThreshold: thresholdDefaults.critical
};
