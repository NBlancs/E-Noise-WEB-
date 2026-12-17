import { test } from "node:test";
import assert from "node:assert/strict";
import { affectsIncidentLog, matchesIncidentQuery, paginateItems } from "../src/utils/incidentsFilter.js";

test("incident logs refresh for new records and late classifications on the selected table", () => {
  for (const type of ["incident:created", "incident:updated"]) {
    const event = { type, incident: { table_id: 2 } };
    assert.equal(affectsIncidentLog(event, ""), true);
    assert.equal(affectsIncidentLog(event, "2"), true);
    assert.equal(affectsIncidentLog(event, "1"), false);
  }
  assert.equal(affectsIncidentLog({ type: "table:update" }, ""), false);
});

const SAMPLE_INCIDENTS = [
  {
    id: 42,
    occurred_at: "2026-12-05T10:15:00.000Z",
    table: { id: 2, table_number: 2, sensor_node_id: "NODE-002" },
    occupant: { full_name: "Maria Santos", email: "maria@studify.ph" },
    category: "Loud Conversation",
    top_class: "Chatter",
    status: "CONFIRMED",
    filter_reason: null,
    notes: "Sustained group discussion"
  },
  {
    id: 43,
    occurred_at: "2026-12-05T11:30:00.000Z",
    table: { id: 5, table_number: 5, sensor_node_id: "NODE-005" },
    occupant: null,
    category: "Impact Noise",
    top_class: "Door",
    status: "IGNORED",
    filter_reason: "non_violation_category",
    notes: ""
  }
];

test("matchesIncidentQuery matches across ID, table, occupant, sound, status, and reason", () => {
  assert.equal(matchesIncidentQuery(SAMPLE_INCIDENTS[0], ""), true);
  assert.equal(matchesIncidentQuery(SAMPLE_INCIDENTS[0], "   "), true);
  assert.equal(matchesIncidentQuery(SAMPLE_INCIDENTS[0], "#42"), true);
  assert.equal(matchesIncidentQuery(SAMPLE_INCIDENTS[0], "maria"), true);
  assert.equal(matchesIncidentQuery(SAMPLE_INCIDENTS[0], "table 2 chatter"), true);
  assert.equal(matchesIncidentQuery(SAMPLE_INCIDENTS[0], "violation"), true);
  assert.equal(matchesIncidentQuery(SAMPLE_INCIDENTS[0], "music"), false);

  assert.equal(matchesIncidentQuery(SAMPLE_INCIDENTS[1], "door"), true);
  assert.equal(matchesIncidentQuery(SAMPLE_INCIDENTS[1], "not a violation sound"), true);
  assert.equal(matchesIncidentQuery(SAMPLE_INCIDENTS[1], "table 5 ignored"), true);
  assert.equal(matchesIncidentQuery(SAMPLE_INCIDENTS[1], "table 2"), false);
});

test("paginateItems slices pages and clamps out-of-range pages safely", () => {
  const rows = Array.from({ length: 25 }, (_, i) => ({ id: i + 1 }));

  const first = paginateItems(rows, 0, 10);
  assert.equal(first.page, 0);
  assert.equal(first.offset, 0);
  assert.equal(first.total, 25);
  assert.equal(first.totalPages, 3);
  assert.deepEqual(first.items.map(r => r.id), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);

  const last = paginateItems(rows, 2, 10);
  assert.equal(last.page, 2);
  assert.equal(last.offset, 20);
  assert.deepEqual(last.items.map(r => r.id), [21, 22, 23, 24, 25]);

  // Deleting the last item on page 3 shouldn't leave an empty page
  const clamped = paginateItems(rows.slice(0, 20), 2, 10);
  assert.equal(clamped.page, 1);
  assert.equal(clamped.offset, 10);
  assert.equal(clamped.items.length, 10);

  const empty = paginateItems([], 3, 10);
  assert.equal(empty.page, 0);
  assert.equal(empty.total, 0);
  assert.equal(empty.totalPages, 1);
  assert.deepEqual(empty.items, []);
});
