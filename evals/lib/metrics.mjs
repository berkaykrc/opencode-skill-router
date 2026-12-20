// Pure metric and gate helpers. Gate semantics match production:
// - confidence < minConfidence -> abstain;
// - top label `none` -> abstain;
// - otherwise invoke top; if runner-up exists, margin < threshold, and
//   runner-up is not `none`, picks are [top, runnerUp].

import { MARGIN_TOP2, MIN_CONFIDENCE } from "./config.mjs";

function byteCompare(a, b) {
  return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

function numberOf(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

// Probability entries sorted descending; ties break by UTF-8 byte order.
// Non-finite values are dropped so malformed answers never crash callers.
export function ranked(probabilities) {
  const entries = Object.entries(probabilities ?? {}).filter(
    ([, value]) => typeof value === "number" && Number.isFinite(value),
  );
  entries.sort((a, b) => {
    if (b[1] !== a[1]) return b[1] - a[1];
    return byteCompare(a[0], b[0]);
  });
  return entries;
}

export function argmax(probabilities) {
  const top = ranked(probabilities)[0];
  return top ? top[0] : null;
}

export function applyGate({
  probabilities,
  confidence,
  minConfidence = MIN_CONFIDENCE,
  margin = MARGIN_TOP2,
} = {}) {
  const order = ranked(probabilities);
  const top = order[0] ?? null;
  const runnerUp = order[1] ?? null;
  const topProbability = top ? top[1] : 0;
  const conf =
    typeof confidence === "number" && Number.isFinite(confidence)
      ? confidence
      : topProbability;
  const gap = top && runnerUp ? top[1] - runnerUp[1] : null;
  const base = {
    picks: [],
    top: top ? top[0] : null,
    topProbability,
    runnerUp: runnerUp ? runnerUp[0] : null,
    runnerUpProbability: runnerUp ? runnerUp[1] : null,
    confidence: conf,
    margin: gap,
    minConfidence,
    marginThreshold: margin,
  };

  if (!top) return { ...base, action: "abstain", reason: "empty" };
  if (conf < minConfidence) {
    return { ...base, action: "abstain", reason: "low-confidence" };
  }
  if (top[0] === "none") return { ...base, action: "abstain", reason: "none" };

  const picks = [top[0]];
  if (runnerUp && runnerUp[0] !== "none" && gap !== null && gap < margin) {
    picks.push(runnerUp[0]);
  }
  return { ...base, action: "invoke", picks, reason: "invoke" };
}

// Arm B: run the choice gate, then block it when the parallel `noul` scope
// probability is below the cutoff. A missing or non-numeric noul is 0, so
// an unparseable scope answer abstains.
//
// The choice answer is an envelope `{ choice, confidence, probabilities }`.
// Only a plain object at `answer.probabilities` is read as a probability
// map; anything else abstains. Envelope fields (confidence, choice, ...)
// are never treated as labels.
export function applyNoulGate({
  choiceAnswer,
  noulAnswer,
  minConfidence = MIN_CONFIDENCE,
  margin = MARGIN_TOP2,
  noulCutoff = 0,
} = {}) {
  const answer = choiceAnswer !== null && typeof choiceAnswer === "object" && !Array.isArray(choiceAnswer)
    ? choiceAnswer
    : {};
  const rawProbabilities = answer.probabilities;
  const probabilities =
    rawProbabilities !== null &&
    typeof rawProbabilities === "object" &&
    !Array.isArray(rawProbabilities)
      ? rawProbabilities
      : {};
  const confidence = answer.confidence;
  const choice = applyGate({ probabilities, confidence, minConfidence, margin });
  const noul =
    typeof noulAnswer === "number" && Number.isFinite(noulAnswer) ? noulAnswer : 0;
  const cutoff =
    typeof noulCutoff === "number" && Number.isFinite(noulCutoff) ? noulCutoff : 0;
  const scopeBlocked = noul < cutoff;
  const result = {
    ...choice,
    scopeBlocked,
    noul,
    choiceAction: choice.action,
    choicePicks: [...choice.picks],
  };
  if (scopeBlocked) {
    result.action = "abstain";
    result.picks = [];
    result.reason = "scope";
  }
  return result;
}

// `abstain`, or `invoke:<sorted picks joined by +>`.
export function routeOutcomeKey(gate) {
  const picks = Array.isArray(gate?.picks)
    ? gate.picks.filter((id) => typeof id === "string" && id.length > 0)
    : [];
  if (gate?.action !== "invoke" || picks.length === 0) return "abstain";
  return `invoke:${[...picks].sort(byteCompare).join("+")}`;
}

// Union of keys, missing (or non-finite) as 0 for diffs. `bitIdentical`
// requires the same sorted key list and Object.is on every value.
export function compareMaps(a, b) {
  const left = a ?? {};
  const right = b ?? {};
  const sortedLeft = Object.keys(left).sort(byteCompare);
  const sortedRight = Object.keys(right).sort(byteCompare);
  const sameKeys =
    sortedLeft.length === sortedRight.length &&
    sortedLeft.every((key, index) => key === sortedRight[index]);
  const union = [...new Set([...sortedLeft, ...sortedRight])].sort(byteCompare);
  let maxAbsDiff = 0;
  let sumAbsDiff = 0;
  for (const key of union) {
    const diff = Math.abs(numberOf(left[key]) - numberOf(right[key]));
    if (diff > maxAbsDiff) maxAbsDiff = diff;
    sumAbsDiff += diff;
  }
  const meanAbsDiff = union.length === 0 ? 0 : sumAbsDiff / union.length;
  const bitIdentical =
    sameKeys && sortedLeft.every((key) => Object.is(left[key], right[key]));
  return { bitIdentical, meanAbsDiff, maxAbsDiff };
}

function finiteValues(values) {
  return (Array.isArray(values) ? values : []).filter(
    (value) => typeof value === "number" && Number.isFinite(value),
  );
}

export function mean(values) {
  const list = finiteValues(values);
  if (list.length === 0) return null;
  return list.reduce((sum, value) => sum + value, 0) / list.length;
}

// Linear interpolation between closest ranks.
export function percentile(values, p) {
  const list = finiteValues(values).sort((x, y) => x - y);
  if (list.length === 0) return null;
  const q =
    typeof p === "number" && Number.isFinite(p) ? Math.min(100, Math.max(0, p)) : 50;
  const rank = (q / 100) * (list.length - 1);
  const low = Math.floor(rank);
  const high = Math.ceil(rank);
  if (low === high) return list[low];
  return list[low] + (list[high] - list[low]) * (rank - low);
}

export function median(values) {
  return percentile(values, 50);
}
