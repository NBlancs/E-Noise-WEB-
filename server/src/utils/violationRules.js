// Pure rules that decide whether a recorded incident earns a strike, from
// the ML labels collected while it lasted. No database access here, so the
// rules are easy to test and to explain.
//
// WHETHER an incident is recorded never depends on these labels: a streak at
// or above the critical threshold that lasts the table's
// confirmation_seconds is always recorded (telemetryService.js). The labels
// only decide what it is: only VIOLATION_CATEGORIES become CONFIRMED (strike,
// critical bulb). No usable label = UNVERIFIED; any other sound = IGNORED
// ("not a violation"). An admin can still confirm either one by hand.
import { env } from "../config/env.js";
import { ML_CATEGORIES, ML_UNCLASSIFIED, VIOLATION_CATEGORIES } from "../data/constants.js";

export { VIOLATION_CATEGORIES };

// A label is only usable at or above this confidence (0-1). Below it, it
// counts as no label (UNVERIFIED). PLACEHOLDER: tune with labelled
// recordings from the study hub.
export const MIN_CONFIDENCE = env.minConfidence;

// An UNVERIFIED incident still takes labels that arrive while its streak
// lasts and up to this many seconds after it ends (clips still in flight).
export const LATE_LABEL_SECONDS = 15;

const result = (verdict, status, filter_reason, best) => ({
  verdict,
  status,
  filter_reason,
  category: best?.category ?? null,
  confidence: best?.confidence ?? null,
  top_class: best?.top_class ?? null
});

const isKnown = label => label && (label.category === ML_UNCLASSIFIED || ML_CATEGORIES.includes(label.category)) &&
  Number.isFinite(Number(label.confidence));
const byConfidence = (a, b) => Number(b.confidence) - Number(a.confidence);

/**
 * Picks the most common category among `labels`, ties broken by the highest
 * single confidence. Returns that category's most confident label.
 */
function representative(labels) {
  const groups = new Map();
  for (const label of labels) {
    if (!groups.has(label.category)) groups.set(label.category, []);
    groups.get(label.category).push(label);
  }
  let best = null;
  for (const group of groups.values()) {
    group.sort(byConfidence);
    if (!best || group.length > best.length || (group.length === best.length && byConfidence(group[0], best[0]) < 0)) best = group;
  }
  return best ? best[0] : null;
}

/**
 * labels: [{ category, confidence, top_class }] collected during one streak.
 * Returns { verdict, status, filter_reason, category, confidence, top_class }:
 *   no labels                                  -> UNVERIFIED (no_classification)
 *   no label with confidence >= minConfidence  -> UNVERIFIED (low_confidence)
 *   strict majority of confident labels in a violation category -> VIOLATION (status CONFIRMED)
 *   otherwise (including a tie)                -> IGNORED (non_violation_category)
 */
export function decideVerdict(labels, { minConfidence = MIN_CONFIDENCE, violationCategories = VIOLATION_CATEGORIES } = {}) {
  const known = (Array.isArray(labels) ? labels : []).filter(isKnown).map(l => ({ ...l, confidence: Number(l.confidence), top_class: l.top_class ?? null }));
  if (!known.length) return result("UNVERIFIED", "UNVERIFIED", "no_classification", null);

  const confident = known.filter(l => l.category !== ML_UNCLASSIFIED && l.confidence >= minConfidence);
  if (!confident.length) {
    // Keep the best guess for review, but an unverified event has no category.
    const best = [...known].sort(byConfidence)[0];
    return result("UNVERIFIED", "UNVERIFIED", "low_confidence", { ...best, category: null });
  }

  const violating = confident.filter(l => violationCategories.includes(l.category));
  if (violating.length * 2 > confident.length) return result("VIOLATION", "CONFIRMED", null, representative(violating));

  const other = confident.filter(l => !violationCategories.includes(l.category));
  return result("IGNORED", "IGNORED", "non_violation_category", representative(other.length ? other : confident));
}
