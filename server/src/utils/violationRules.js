import { env } from "../config/env.js";
import { GENERAL_NOISE, ML_CATEGORIES, ML_UNCLASSIFIED } from "../data/constants.js";

export const MIN_CONFIDENCE = env.minConfidence;
export const LATE_LABEL_SECONDS = 15;

function isKnown(label) {
  if (!label || (label.category !== ML_UNCLASSIFIED && !ML_CATEGORIES.includes(label.category))) return false;
  const value = label.confidence;
  if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return false;
  const score = Number(value);
  return Number.isFinite(score) && score >= 0 && score <= 1;
}

/** Describe a confirmed dB violation using the sound evidence available. */
export function describeViolationSound(labels, minConfidence = MIN_CONFIDENCE) {
  const known = (Array.isArray(labels) ? labels : []).filter(isKnown)
    .map(label => ({ ...label, confidence: Number(label.confidence) }));
  known.sort((a, b) => b.confidence - a.confidence);
  const confident = known.filter(label => label.category !== ML_UNCLASSIFIED && label.confidence >= minConfidence);
  const consensus = confident.find(candidate =>
    confident.filter(label => label.category === candidate.category).length * 2 > confident.length);
  const best = consensus ?? (confident.length ? null : known[0]);
  return {
    category: consensus?.category ?? GENERAL_NOISE,
    confidence: best?.confidence ?? null,
    top_class: best?.top_class ?? null
  };
}
