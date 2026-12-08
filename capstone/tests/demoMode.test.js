// Demo mode must never touch the real sensors (NODE-001, NODE-002) or real readings.
// Run: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { applyDemo, createSimulation, demoLedCounts, isDemoNode, stepSimulation, DEMO_NODE_IDS, QUIET_RANGE, LOUD_RANGE, TICK_MS } from "../src/demo/simulator.js";

const table = (n, extra = {}) => ({
  id: n, table_number: n, sensor_node_id: `NODE-00${n}`, warning_threshold: 68, critical_threshold: 75,
  confirmation_seconds: 10, configured_status: "AVAILABLE", is_online: false, current_db: null, ...extra
});

function seeded(seed = 7) {
  let s = seed;
  return () => ((s = (s * 16807) % 2147483647) / 2147483647);
}

function run(steps, rng = seeded()) {
  let now = 1_000_000;
  let sim = createSimulation(now, rng);
  const seen = [];
  for (let i = 0; i < steps; i++) {
    now += TICK_MS;
    sim = stepSimulation(sim, now, {}, rng);
    seen.push(sim);
  }
  return seen;
}

test("NODE-001 and NODE-002 are never demo nodes", () => {
  for (const id of ["NODE-001", "node-001", "NODE-002", " node-002 "]) assert.equal(isDemoNode(id), false, id);
  assert.deepEqual(DEMO_NODE_IDS, ["NODE-003", "NODE-004", "NODE-005", "NODE-006", "NODE-007"]);
  assert.equal(isDemoNode("NODE-008"), false);
});

test("Tables 1-2 keep their real data (even offline); tables 3-7 get demo values", () => {
  const real = table(1, { is_online: true, current_db: 63.4, status: "SAFE" });
  const offlineReal = table(2); // offline, no reading: stays "--" / OFFLINE
  const tables = [real, offlineReal, ...[3, 4, 5, 6, 7].map(n => table(n))];
  const frozen = JSON.stringify(tables);
  const out = applyDemo(tables, run(3).at(-1));
  assert.equal(out[0], real, "Table 1 is the same object");
  assert.equal(out[1], offlineReal, "Table 2 is the same object");
  assert.equal(out[1].is_online, false);
  assert.equal(out[1].current_db, null);
  assert.equal(out[1].demo, undefined);
  assert.equal(JSON.stringify(tables), frozen, "input not changed");
  for (const t of out.slice(2)) {
    assert.equal(t.demo, true);
    assert.equal(t.is_online, true);
    assert.ok(Number.isFinite(t.current_db));
  }
});

test("a demo node that is really online keeps its real data", () => {
  const live = table(5, { is_online: true, current_db: 60.1 });
  const out = applyDemo([live], run(2).at(-1));
  assert.equal(out[0], live);
});

test("a table set to OFFLINE by an admin is left alone", () => {
  const off = table(4, { configured_status: "OFFLINE" });
  assert.equal(applyDemo([off], run(2).at(-1))[0], off);
});

test("levels stay realistic, and loud events and violations happen", () => {
  const states = run(150); // 5 minutes
  let loud = 0;
  let violation = false;
  for (const sim of states) {
    for (const node of Object.values(sim.nodes)) {
      assert.ok(node.db >= QUIET_RANGE[0] - 1.5 && node.db <= LOUD_RANGE[1] + 1, `level ${node.db}`);
    }
    const active = Object.values(sim.nodes).filter(n => n.phase !== "quiet").length;
    assert.ok(active <= 2, "at most 2 tables loud at once");
    if (active) loud += 1;
    if (Object.values(sim.nodes).some(n => n.decided)) violation = true;
  }
  assert.ok(loud > 0, "some loud moments");
  assert.ok(violation, "at least one violation in 5 minutes");
});

test("LED counts match the server rules (68 / 75)", () => {
  assert.deepEqual(demoLedCounts(60, 68, 75), { green: 3, yellow: 0, red: 0 });
  assert.deepEqual(demoLedCounts(60.8, 68, 75), { green: 4, yellow: 0, red: 0 });
  assert.deepEqual(demoLedCounts(70, 68, 75), { green: 5, yellow: 1, red: 0 });
  assert.deepEqual(demoLedCounts(76, 68, 75), { green: 5, yellow: 3, red: 1 });
  assert.deepEqual(demoLedCounts(82, 68, 75), { green: 5, yellow: 3, red: 2 });
});
