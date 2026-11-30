// Phone settings that are easy to undo by accident: no zoom, 16px form
// fields (iOS zooms into anything smaller), no sideways page scroll, and
// every dB value labelled as an estimate. Run: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const read = file => fs.readFileSync(path.join(root, file), "utf8");

test("viewport: no zoom", () => {
  const html = read("index.html");
  const viewport = /<meta name="viewport" content="([^"]+)"/.exec(html)?.[1];
  assert.equal(viewport, "width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no");
});

test("form fields are at least 16px; no double-tap zoom; no sideways page scroll", () => {
  const css = read("src/styles.css");
  const rule = /\.form-input, \.form-select, \.form-textarea \{([^}]+)\}/.exec(css)?.[1] ?? "";
  const size = Number(/font-size:\s*(\d+)px/.exec(rule)?.[1]);
  assert.ok(size >= 16, `form field font is ${size}px`);
  assert.match(css, /html, body, #root \{ touch-action: manipulation; \}/);
  assert.match(css, /body \{[^}]*overflow-x: clip;/);
  assert.match(css, /\.table-wrap \{ overflow-x: auto;/, "wide tables scroll inside their own box");
});

test("no dB value in the UI is shown without the estimate label", () => {
  // Every reading is an estimate: pages use DB_UNIT ("dB (est.)"), never a bare "dB".
  const files = [];
  const walk = dir => {
    for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const rel = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(rel);
      else if (/\.jsx?$/.test(entry.name)) files.push(rel);
    }
  };
  walk("src");
  const bare = [];
  for (const file of files) {
    read(file).split("\n").forEach((line, i) => {
      // label: "dB", unit="dB", `${v} dB`, ">... dB<", "(dB)" -- but not "dB (est.)", "dB(A)" or the offset field.
      if (/label: "dB"|unit="dB"|unit = "dB"|\$\{v\} dB`|\(dB\)|} dB[,<.]/.test(line) && !/DB_UNIT|dB \(est\.\)|Offset \(dB/.test(line)) bare.push(`${file}:${i + 1}`);
    });
  }
  assert.deepEqual(bare, []);
  assert.match(read("src/utils/formatting.js"), /"dB \(est\.\)"/);
});
