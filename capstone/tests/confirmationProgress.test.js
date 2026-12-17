import { test } from "node:test";
import assert from "node:assert/strict";
import { confirmationProgress } from "../src/utils/confirmationProgress.js";

test("a stalled feed cannot complete the countdown using the browser clock", () => {
  const snapshot = { since: "2026-12-17T07:34:00Z", last_loud_at: "2026-12-17T07:34:05Z", loud_seconds: 6 };
  assert.equal(confirmationProgress(snapshot), 5);
  assert.equal(confirmationProgress({ ...snapshot, progress_seconds: 0 }), 0);
  assert.equal(confirmationProgress({ ...snapshot, loud_seconds: 3 }), 3);
  assert.equal(confirmationProgress({ ...snapshot, last_loud_at: null }), 0);
});
