import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    backend: { type: "string" },
    esp32: { type: "string" },
    node: { type: "string" },
    help: { type: "boolean" }
  }
});
if (values.help || (!values.backend && !values.esp32)) {
  console.log("Usage: node tools/latency-report.mjs [--backend <log>] [--esp32 <log>] [--node <node_id>]");
  process.exit(values.help ? 0 : 1);
}

const identity = row => JSON.stringify([row.node_id, row.boot_id ?? null, row.seq]);

function readSamples(path, source) {
  const rows = new Map();
  let malformed = 0;
  let duplicates = 0;
  if (path) {
    const bytes = readFileSync(path);
    const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? "utf16le" : "utf8";
    const marker = `[latency:${source}] `;
    for (const line of bytes.toString(encoding).split(/\r?\n/)) {
      const start = line.indexOf(marker);
      if (start < 0) continue;
      try {
        const row = JSON.parse(line.slice(start + marker.length));
        if (typeof row?.node_id !== "string" || !Number.isInteger(row.seq) || row.seq <= 0 ||
          (source === "esp32" && !["publish", "publish_failed", "led", "local_led"].includes(row.event))) {
          malformed++;
          continue;
        }
        if (values.node && row.node_id !== values.node) continue;
        const key = source === "esp32" ? `${row.event}:${identity(row)}` : identity(row);
        if (rows.has(key)) duplicates++;
        else rows.set(key, row);
      } catch {
        malformed++;
      }
    }
    if (malformed || duplicates) console.log(`${source}: skipped ${malformed} malformed and ${duplicates} duplicate log lines.`);
  }
  return [...rows.values()];
}

const metrics = new Map();
function add(label, ms) {
  if (!Number.isFinite(ms) || ms < 0) return;
  if (!metrics.has(label)) metrics.set(label, []);
  metrics.get(label).push(ms);
}

const backend = readSamples(values.backend, "backend");
const dashboard = readSamples(values.backend, "dashboard");
const device = readSamples(values.esp32, "esp32");
const sent = new Map(device.filter(row => row.event === "publish").map(row => [identity(row), row]));
const applied = device.filter(row => row.event === "led");

if (values.esp32) {
  console.log(`ESP32: ${sent.size} successful telemetry publish calls, ${applied.length} matched LED commands, ${device.filter(row => row.event === "publish_failed").length} failed publish calls.`);
  for (const row of sent.values()) add("ESP32 reading generated → publish", row.generated_to_publish_ms);
  for (const row of device.filter(row => row.event === "local_led")) {
    add("ESP32 reading generated → local bar", row.generated_to_local_gpio_ms);
    add("ESP32 local bar calculation and writes", Number.isFinite(row.local_render_us) ? row.local_render_us / 1000 : null);
  }
  for (const row of applied) {
    add("ESP32 MQTT round trip", row.round_trip_ms);
    add("ESP32 LED callback → GPIO complete", row.receive_to_gpio_ms);
    add("ESP32 GPIO update block", Number.isFinite(row.gpio_us) ? row.gpio_us / 1000 : null);
    const parts = [sent.get(identity(row))?.generated_to_publish_ms, row.round_trip_ms, row.receive_to_gpio_ms];
    if (parts.every(Number.isFinite)) add("ESP32 reading generated → GPIO complete", parts.reduce((sum, ms) => sum + ms, 0));
  }
}

if (values.backend) {
  const replies = backend.filter(row => Number.isFinite(row.receive_to_led_publish_ms));
  console.log(`Backend: ${backend.length} telemetry traces, ${replies.length} reached the LED publish call.`);
  if (values.esp32) console.log(`Correlated across both logs: ${replies.filter(row => sent.has(identity(row))).length} publishes.`);
  for (const row of backend) {
    add("Backend queue wait", row.queue_ms);
    add("Backend MQTT receive → LED publish", row.receive_to_led_publish_ms);
    add("Backend processing start → LED publish", row.start_to_led_publish_ms);
    add("Backend entire telemetry task", row.processing_ms);
    add("Backend history after LED", row.history_ms);
  }
  // Older captures recorded the snapshot inside the telemetry task.
  for (const row of [...backend, ...dashboard]) {
    add("Backend dashboard queue wait", row.dashboard_queue_ms);
    add("Backend dashboard snapshot", row.dashboard_serialize_ms);
    add("Backend WebSocket broadcast", row.dashboard_broadcast_ms);
  }
  for (const row of [...backend, ...dashboard]) {
    for (const operation of row.database ?? []) {
      add(`Database ${operation.phase} ${operation.operation}`, operation.ms);
    }
  }
}

if (!metrics.size) {
  console.error("No latency samples found. Check the logging flags, selected node, and capture files.");
  process.exitCode = 1;
} else {
  console.log("\n| Metric | N | Min (ms) | Median (ms) | P95 (ms) | Max (ms) |");
  console.log("|---|---:|---:|---:|---:|---:|");
  for (const [label, samples] of metrics) {
    samples.sort((a, b) => a - b);
    const n = samples.length;
    const median = (samples[Math.floor((n - 1) / 2)] + samples[Math.floor(n / 2)]) / 2;
    const summary = [samples[0], median, samples[Math.ceil(n * 0.95) - 1], samples[n - 1]];
    console.log(`| ${label} | ${n} | ${summary.map(ms => ms.toFixed(3)).join(" | ")} |`);
  }
}
