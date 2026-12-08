// Demo readings for the presentation. Frontend only: nothing here calls the
// API or writes to the database. Plain functions (no React, no Vite), so
// `npm test` can check them.
//
// Only NODE-003..NODE-007 are ever simulated. NODE-001 and NODE-002 are
// real sensors and are never touched (offline = "--" and OFFLINE, as usual),
// and a demo node that is really online keeps its real readings.

export const REAL_NODE_IDS = ["NODE-001", "NODE-002"];
export const DEMO_NODE_IDS = ["NODE-003", "NODE-004", "NODE-005", "NODE-006", "NODE-007"];

// Studify levels (dB est.): quiet room, someone talking, a loud stretch.
export const QUIET_RANGE = [58, 65];
export const TALK_RANGE = [69.5, 74];
export const LOUD_RANGE = [78, 85];
export const TICK_MS = 2000;

const MAX_ACTIVE_EVENTS = 2; // at most 2 tables above quiet at once
const DEFAULTS = { warning: 68, critical: 75, confirmation: 10 };
const LED_GREEN_FLOOR = 50; // server/src/utils/ledLogic.js defaults
const LED_RED_STEP = 5;

export function isDemoNode(nodeId) {
  const id = String(nodeId ?? "").trim().toUpperCase();
  return !REAL_NODE_IDS.includes(id) && DEMO_NODE_IDS.includes(id);
}

const between = (rng, [lo, hi]) => lo + rng() * (hi - lo);
const round1 = n => Math.round(n * 10) / 10;

/** Fresh simulation state. The first loud moment comes soon, so a demo shows it quickly. */
export function createSimulation(now = Date.now(), rng = Math.random) {
  const nodes = {};
  for (const id of DEMO_NODE_IDS) {
    const db = between(rng, QUIET_RANGE);
    nodes[id] = {
      db,
      target: between(rng, QUIET_RANGE),
      phase: "quiet",
      phaseUntil: 0,
      loudSince: null,
      decided: false,
      sum: 61.5 * 600 + db, // seeds a believable 24 h average and peak
      count: 601,
      peak: round1(between(rng, [76, 83])),
      updatedAt: now
    };
  }
  return { nodes, nextEventAt: now + 4000, eventCount: 0 };
}

/**
 * One step (every TICK_MS). Returns a new state; the old one is not changed.
 * configs: { [nodeId]: { warning, critical, confirmation } } from the real tables.
 */
export function stepSimulation(state, now = Date.now(), configs = {}, rng = Math.random) {
  const nodes = {};
  for (const [id, node] of Object.entries(state.nodes)) nodes[id] = { ...node };

  // End finished events.
  for (const node of Object.values(nodes)) {
    if (node.phase !== "quiet" && now >= node.phaseUntil) {
      node.phase = "quiet";
      node.target = between(rng, QUIET_RANGE);
    }
  }

  // Start a new event now and then: one table talks, or goes loud long
  // enough to become a violation (shows the critical LED and the progress bar).
  let { nextEventAt, eventCount } = state;
  if (now >= nextEventAt) {
    const active = Object.values(nodes).filter(n => n.phase !== "quiet").length;
    const quiet = Object.keys(nodes).filter(id => nodes[id].phase === "quiet");
    if (active < MAX_ACTIVE_EVENTS && quiet.length) {
      const id = quiet[Math.floor(rng() * quiet.length)];
      const confirmation = (configs[id]?.confirmation ?? DEFAULTS.confirmation) * 1000;
      // Every other event is loud, so violations show up regularly.
      const loud = eventCount % 2 === 0;
      nodes[id].phase = loud ? "loud" : "talk";
      nodes[id].phaseUntil = now + (loud ? confirmation + between(rng, [8000, 14000]) : between(rng, [8000, 14000]));
      eventCount += 1;
    }
    nextEventAt = now + between(rng, [12000, 22000]);
  }

  for (const [id, node] of Object.entries(nodes)) {
    const cfg = { ...DEFAULTS, ...configs[id] };
    const range = node.phase === "loud" ? LOUD_RANGE : node.phase === "talk" ? TALK_RANGE : QUIET_RANGE;
    // Quiet: drift to a new level every few ticks. Talking: keeps moving.
    if (node.phase !== "quiet" || rng() < 0.3) node.target = between(rng, range);
    const next = node.db + (node.target - node.db) * 0.5 + (rng() - 0.5) * 1.2;
    node.db = Math.min(range[1] + 1, Math.max(range[0] - 1.5, next));

    // Loud streak timing, as the server does it: at/above critical for the
    // confirmation time -> decided (a loud event is a Loud Conversation).
    if (node.db >= cfg.critical) {
      node.loudSince ??= now;
      if (!node.decided && now - node.loudSince >= cfg.confirmation * 1000) node.decided = true;
    } else {
      node.loudSince = null;
      node.decided = false;
    }

    node.sum += node.db;
    node.count += 1;
    node.peak = Math.max(node.peak, round1(node.db));
    node.updatedAt = now;
  }

  return { nodes, nextEventAt, eventCount };
}

/** LED counts for a level. Same rules as server/src/utils/ledLogic.js computeLedCounts. */
export function demoLedCounts(db, warning, critical) {
  if (db < warning) {
    const floor = Math.min(LED_GREEN_FLOOR, warning - 10);
    const green = Math.min(5, Math.max(1, 1 + Math.floor(((db - floor) / (warning - floor)) * 5 + 1e-9)));
    return { green, yellow: 0, red: 0 };
  }
  if (db < critical) {
    const span = critical - warning || 1;
    return { green: 5, yellow: Math.min(3, Math.max(1, Math.floor(((db - warning) / span) * 3) + 1)), red: 0 };
  }
  return { green: 5, yellow: 3, red: db >= critical + LED_RED_STEP ? 2 : 1 };
}

function levelFor(db, warning, critical) {
  if (db >= critical) return "CRITICAL";
  if (db >= warning) return "WARNING";
  return "SAFE";
}

/** The thresholds the simulation needs, per demo node, from the real tables. */
export function demoConfigs(tables = []) {
  const configs = {};
  for (const t of tables) {
    if (!t || !isDemoNode(t.sensor_node_id)) continue;
    configs[String(t.sensor_node_id).trim().toUpperCase()] = {
      warning: Number(t.warning_threshold) || DEFAULTS.warning,
      critical: Number(t.critical_threshold) || DEFAULTS.critical,
      confirmation: Number(t.confirmation_seconds) || DEFAULTS.confirmation
    };
  }
  return configs;
}

/**
 * Overlays demo readings on a table list. Returns the same array when
 * nothing changes. A table is only filled when it is a demo node, the real
 * node is not online, and the admin hasn't set the table to OFFLINE.
 * The input objects are never changed.
 */
export function applyDemo(tables, state) {
  if (!Array.isArray(tables) || !state) return tables;
  let changed = false;
  const out = tables.map(table => {
    const id = String(table?.sensor_node_id ?? "").trim().toUpperCase();
    if (!isDemoNode(id) || table.is_online || table.configured_status === "OFFLINE") return table;
    const node = state.nodes[id];
    if (!node) return table;
    changed = true;

    const warning = Number(table.warning_threshold) || DEFAULTS.warning;
    const critical = Number(table.critical_threshold) || DEFAULTS.critical;
    const db = round1(node.db);
    const status = levelFor(db, warning, critical);
    const talking = node.phase !== "quiet";
    const lastSeen = new Date(node.updatedAt).toISOString();
    return {
      ...table,
      demo: true,
      is_online: true,
      current_db: db,
      status,
      avg_db: round1(node.sum / node.count),
      peak_db: node.peak,
      classification: talking ? "Loud Conversation" : "Ambient Baseline",
      confidence: talking ? 0.86 : 0.78,
      is_monitoring: node.loudSince != null && !node.decided,
      monitoring: node.loudSince != null
        ? { since: new Date(node.loudSince).toISOString(), last_loud_at: lastSeen, required_seconds: Number(table.confirmation_seconds) || DEFAULTS.confirmation, label_count: 0, decided: node.decided, awaiting_label: false, peak_db: node.peak }
        : null,
      cooldown_until: null,
      led_state: { ...demoLedCounts(db, warning, critical), critical: node.decided && status === "CRITICAL" && table.configured_status !== "PAUSED" },
      sensor_status: { ...(table.sensor_status || {}), is_online: true, last_seen: lastSeen, raw_db: null }
    };
  });
  return changed ? out : tables;
}
