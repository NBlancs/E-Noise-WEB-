import { test } from "node:test";
import assert from "node:assert/strict";
import { describeViolationSound } from "../src/utils/violationRules.js";

const label = (category, confidence, top_class) => ({ category, confidence, top_class });

test("missing and uncertain sound produce General Noise; evidence is preserved", () => {
  assert.deepEqual(describeViolationSound([]), { category: "General Noise", confidence: null, top_class: null });
  assert.deepEqual(describeViolationSound([label("Unclassified", 0.43, "Speech")]),
    { category: "General Noise", confidence: 0.43, top_class: "Speech" });
  assert.equal(describeViolationSound([label("Speech", 1), label("Music", null)]).category, "General Noise");
});

test("a majority among confident clips supplies the sound label", () => {
  const clips = [label("Music", 0.5), label("Music", "0.8", "Guitar"), label("Loud Conversation", 0.95), label("Unclassified", 0.99)];
  assert.deepEqual(describeViolationSound(clips, 0.5), { category: "Music", confidence: 0.8, top_class: "Guitar" });
});

test("a tie abstains and other reliable categories remain available", () => {
  assert.equal(describeViolationSound([label("Music", 0.9), label("Loud Conversation", 0.7)]).category, "General Noise");
  assert.equal(describeViolationSound([label("Ambient Baseline", 0.8)]).category, "Ambient Baseline");
  assert.equal(describeViolationSound([label("Impact Noise", 0.8)]).category, "Impact Noise");
});
