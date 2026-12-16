// Unit tests for cross-category strike recording, late ML label
// re-evaluation, admin category edits, and Render blueprint defaults.
// Runs without TEST_DATABASE_URL by mocking the PostgreSQL pool.
import { test, beforeEach, after, mock } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "test-secret-that-is-long-enough-for-the-checks-1234";

const { pool } = await import("../src/config/db.js");
const { env } = await import("../src/config/env.js");
const { recordViolationIfApplicable } = await import("../src/services/violationsService.js");
const { updateAutomaticSoundLabel, updateIncident } = await import("../src/services/incidentsService.js");

let db;

function resetFakeDb() {
  db = {
    occupants: [
      {
        id: 1,
        full_name: "Test Occupant",
        email: "occ@test.local",
        status: "ACTIVE",
        strikes_since: null,
        ban_started_at: null,
        ban_until: null,
        ban_strikes_since: null
      }
    ],
    incidents: [],
    violations: []
  };
}

function runFakeQuery(text, params = []) {
  const sql = text.replace(/\s+/g, " ").trim();

  if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") {
    return { rows: [], rowCount: 0 };
  }

  if (sql.startsWith("SELECT * FROM violations WHERE incident_id = $1")) {
    const row = db.violations.find(v => v.incident_id === params[0]);
    return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
  }

  if (sql.includes("FROM occupants WHERE id = $1")) {
    const occ = db.occupants.find(o => o.id === params[0]);
    return { rows: occ ? [{ ...occ }] : [], rowCount: occ ? 1 : 0 };
  }

  if (sql.startsWith("SELECT COUNT(*)::int AS count FROM violations WHERE occupant_id = $1")) {
    const [occupantId, hours] = params;
    const cutoff = Date.now() - hours * 3600 * 1000;
    const count = db.violations.filter(v => v.occupant_id === occupantId && v.created_at.getTime() > cutoff).length;
    return { rows: [{ count }], rowCount: 1 };
  }

  if (sql.includes("FROM violations v JOIN incidents i ON i.id = v.incident_id")) {
    const [occupantId, category, secs] = params;
    const cutoff = Date.now() - secs * 1000;
    const match = db.violations.find(v => {
      if (v.occupant_id !== occupantId || v.created_at.getTime() <= cutoff) return false;
      const inc = db.incidents.find(i => i.id === v.incident_id);
      return inc?.category === category;
    });
    return { rows: match ? [{ "?column?": 1 }] : [], rowCount: match ? 1 : 0 };
  }

  if (sql.startsWith("SELECT COALESCE(MAX(violation_number), 0)::int + 1 AS next FROM violations")) {
    const nums = db.violations.filter(v => v.occupant_id === params[0]).map(v => v.violation_number);
    return { rows: [{ next: (nums.length ? Math.max(...nums) : 0) + 1 }], rowCount: 1 };
  }

  if (sql.startsWith("INSERT INTO violations")) {
    const [occupant_id, incident_id, table_id, violation_number] = params;
    const row = {
      id: db.violations.length + 1,
      occupant_id,
      incident_id,
      table_id,
      violation_number,
      created_at: new Date()
    };
    db.violations.push(row);
    return { rows: [row], rowCount: 1 };
  }

  if (sql.includes("FROM violations v JOIN occupants o ON o.id = v.occupant_id")) {
    const [occupantId, days] = params;
    const occ = db.occupants.find(o => o.id === occupantId);
    const cutoff = Date.now() - days * 86400 * 1000;
    const count = db.violations.filter(v =>
      v.occupant_id === occupantId &&
      (!occ?.strikes_since || v.created_at > occ.strikes_since) &&
      v.created_at.getTime() > cutoff
    ).length;
    return { rows: [{ count }], rowCount: 1 };
  }

  if (sql.startsWith("UPDATE occupants SET status = 'BANNED'")) {
    const [id, days] = params;
    const occ = db.occupants.find(o => o.id === id);
    if (occ) {
      const now = new Date();
      occ.status = "BANNED";
      occ.ban_started_at = now;
      occ.ban_until = new Date(now.getTime() + days * 86400 * 1000);
      occ.ban_strikes_since = occ.strikes_since;
      occ.strikes_since = now;
    }
    return { rows: occ ? [occ] : [], rowCount: occ ? 1 : 0 };
  }

  if (sql.startsWith("UPDATE table_assignments SET released_at = NOW()")) {
    return { rows: [], rowCount: 0 };
  }

  if (sql.startsWith("SELECT i.*, t.table_number, t.sensor_node_id, o.full_name AS occupant_name FROM incidents i")) {
    const inc = db.incidents.find(i => i.id === params[0]);
    if (!inc) return { rows: [], rowCount: 0 };
    const occ = db.occupants.find(o => o.id === inc.occupant_id);
    return {
      rows: [{
        ...inc,
        table_number: 1,
        sensor_node_id: "node-1",
        occupant_name: occ?.full_name ?? null
      }],
      rowCount: 1
    };
  }

  if (sql.startsWith("UPDATE incidents SET category = $2, confidence = $3, top_class = $4")) {
    const [id, category, confidence, top_class] = params;
    const inc = db.incidents.find(i => i.id === id);
    if (!inc || inc.status !== "CONFIRMED" || !inc.automatic_streak_started_at) {
      return { rows: [], rowCount: 0 };
    }
    if (inc.category === category && inc.confidence === confidence && inc.top_class === top_class) {
      return { rows: [], rowCount: 0 };
    }
    inc.category = category;
    inc.confidence = confidence;
    inc.top_class = top_class;
    return { rows: [{ ...inc }], rowCount: 1 };
  }

  if (sql.startsWith("UPDATE incidents SET category = COALESCE($2, category)")) {
    const [
      id, category, db_level, hasConf, conf, hasDur, dur,
      bulb, status, notes, occurred, hasFilter, filter, hasTop, top, hasPeak, peak
    ] = params;
    const inc = db.incidents.find(i => i.id === id);
    if (!inc) return { rows: [], rowCount: 0 };
    if (category != null) inc.category = category;
    if (db_level != null) inc.db_level = db_level;
    if (hasConf) inc.confidence = conf;
    if (hasDur) inc.duration_seconds = dur;
    if (bulb != null) inc.bulb_triggered = bulb;
    if (status != null) inc.status = status;
    if (notes != null) inc.notes = notes;
    if (occurred != null) inc.occurred_at = occurred;
    if (hasFilter) inc.filter_reason = filter;
    if (hasTop) inc.top_class = top;
    if (hasPeak) inc.peak_db = peak;
    return { rows: [{ ...inc }], rowCount: 1 };
  }

  if (sql.startsWith("UPDATE sensor_status SET label_incident_id = NULL")) {
    return { rows: [], rowCount: 0 };
  }

  throw new Error(`Unexpected SQL in mock DB: ${sql}`);
}

const fakeClient = {
  query: async (text, params) => runFakeQuery(text, params),
  release: () => {}
};

const connectMock = mock.method(pool, "connect", async () => fakeClient);
const queryMock = mock.method(pool, "query", async (text, params) => runFakeQuery(text, params));

beforeEach(() => {
  resetFakeDb();
  env.maxStrikesPerDay = 0;
  env.strikeCooldownHours = 2;
  env.violationRetentionDays = 30;
});

after(() => {
  connectMock.mock.restore();
  queryMock.mock.restore();
});

function addIncident(overrides = {}) {
  const inc = {
    id: db.incidents.length + 1,
    table_id: 1,
    occupant_id: 1,
    category: "Music",
    db_level: 78,
    confidence: 0.85,
    peak_db: 78,
    top_class: "Music",
    filter_reason: null,
    duration_seconds: 10,
    bulb_triggered: true,
    status: "CONFIRMED",
    notes: "",
    occurred_at: new Date().toISOString(),
    created_at: new Date().toISOString(),
    automatic_streak_started_at: null,
    ...overrides
  };
  db.incidents.push(inc);
  return inc;
}

test("Music followed by Loud Conversation within 2 h records both strikes under default config", async () => {
  const first = addIncident({ category: "Music", top_class: "Music" });
  const second = addIncident({ category: "Loud Conversation", top_class: "Speech" });

  const v1 = await recordViolationIfApplicable(first, fakeClient);
  const v2 = await recordViolationIfApplicable(second, fakeClient);

  assert.ok(v1, "first category (Music) should create a strike");
  assert.ok(v2, "different category (Loud Conversation) should create a second strike");
  assert.equal(db.violations.length, 2);
  assert.deepEqual(db.violations.map(v => v.violation_number), [1, 2]);
});

test("repeated same-category violation (Music -> Music) within 2 h records only 1 strike", async () => {
  const first = addIncident({ category: "Music" });
  const second = addIncident({ category: "Music" });

  const v1 = await recordViolationIfApplicable(first, fakeClient);
  const v2 = await recordViolationIfApplicable(second, fakeClient);

  assert.ok(v1);
  assert.equal(v2, null);
  assert.equal(db.violations.length, 1);
});

test("late ML label changing a cooldown-blocked General Noise incident to Loud Conversation records the strike", async () => {
  const first = addIncident({
    category: "General Noise",
    confidence: null,
    top_class: null,
    automatic_streak_started_at: "2026-12-16T10:00:00.000Z"
  });
  await recordViolationIfApplicable(first, fakeClient);
  assert.equal(db.violations.length, 1);

  // Second streak completes while its clip is still in flight -> starts as General Noise
  // and is blocked by the 2-hour General Noise cooldown.
  const second = addIncident({
    category: "General Noise",
    confidence: null,
    top_class: null,
    automatic_streak_started_at: "2026-12-16T10:05:00.000Z"
  });
  const blocked = await recordViolationIfApplicable(second, fakeClient);
  assert.equal(blocked, null);
  assert.equal(db.violations.length, 1);

  // Late ML label resolves the second incident to Loud Conversation.
  const updated = await updateAutomaticSoundLabel(second.id, {
    category: "Loud Conversation",
    confidence: 0.88,
    top_class: "Speech"
  });
  assert.equal(updated.category, "Loud Conversation");
  assert.equal(db.violations.length, 2, "second strike recorded once category differentiates");

  // Re-running with identical metadata is a no-op and never duplicates strikes.
  const repeat = await updateAutomaticSoundLabel(second.id, {
    category: "Loud Conversation",
    confidence: 0.88,
    top_class: "Speech"
  });
  assert.equal(repeat, null);
  assert.equal(db.violations.length, 2);
});

test("admin category edit on a cooldown-blocked CONFIRMED incident records a strike when changed to another category", async () => {
  const first = addIncident({ category: "Music" });
  await recordViolationIfApplicable(first, fakeClient);
  const second = addIncident({ category: "Music" });
  assert.equal(await recordViolationIfApplicable(second, fakeClient), null);
  assert.equal(db.violations.length, 1);

  const edited = await updateIncident(second.id, { category: "Loud Conversation" });
  assert.equal(edited.category, "Loud Conversation");
  assert.equal(db.violations.length, 2);
});

test("render.yaml disables the cross-category daily strike cap (MAX_STRIKES_PER_DAY=0)", () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
  const renderYaml = readFileSync(path.join(repoRoot, "render.yaml"), "utf8");
  assert.match(renderYaml, /- key:\s*MAX_STRIKES_PER_DAY\s+value:\s*"0"/);
});
