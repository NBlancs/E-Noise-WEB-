import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { computeLedCounts } from "../server/src/utils/ledLogic.js";
import { applyCalibration } from "../server/src/services/telemetryService.js";

const executable = process.argv[2];
assert.ok(executable, "Pass the path to the compiled firmware/tests/led_bar_test.cpp executable.");

// [warning, critical, gain, offset, green floor, red step]
const configurations = [
  [68, 75, 1, 0, 50, 5],
  [14, 15, 0.5, -40, 50, 0],
  [0, 0.01, 2, 40, 0, 1e-7],
  [149.99, 150, 1.005, 0.03, 149, 50],
  [68.04, 75.27, 1.317, -6.18, 39.87654321, 6.12345678],
  [52.35, 61.1, 0.999, 1.7, 43.000000001, 5.199999999],
  [60, 66, 1.05, -2.6, 35, 7],
  [8.12, 98.1, 1.025, 0.29, 0, 0.1]
];
const vectors = [];
for (const config of configurations) {
  const [warning, critical, , , greenFloor, redStep] = config;
  const floor = Math.min(greenFloor, warning - 10);
  const boundaries = [
    floor, ...[1, 2, 3, 4].map(step => floor + (warning - floor) * step / 5),
    warning, ...[1, 2].map(step => warning + (critical - warning) * step / 3),
    critical, critical + redStep
  ];
  for (const edge of boundaries) {
    for (const delta of [-0.01, -1e-12, 0, 1e-12, 0.01]) vectors.push(["D", edge + delta, config]);
  }
  for (let i = 0; i <= 2000; i++) vectors.push(["R", i / 10, config]);
}
const result = spawnSync(executable, [], {
  input: vectors.map(([kind, level, config]) => [kind, level, ...config].join(" ")).join("\n") + "\n",
  encoding: "utf8",
  maxBuffer: 5 * 1024 * 1024
});
assert.ifError(result.error);
assert.equal(result.status, 0, result.stderr);
const outputs = result.stdout.trim().split(/\r?\n/);
assert.equal(outputs.length, vectors.length);
for (let i = 0; i < vectors.length; i++) {
  const [kind, input, [warning, critical, gain, offset, greenFloor, redStep]] = vectors[i];
  const table = {
    warning_threshold: warning, critical_threshold: critical, calibration_gain: gain, calibration_offset_db: offset
  };
  const level = kind === "R" ? applyCalibration(input, table) : input;
  const counts = computeLedCounts(level, table, { greenFloor, redStep });
  const actual = outputs[i].split(" ").map(Number);
  assert.deepEqual(actual, [level, counts.green, counts.yellow, counts.red], JSON.stringify(vectors[i]));
}
console.log(`Matched ${vectors.length} vectors across ${configurations.length} configurations. Native config, recovery, and failsafe assertions passed.`);
