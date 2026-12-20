// Analyzer for Decision 2 eval JSONL responses.
//
// Consumes Task 2 gate/metrics helpers and Task 3 JSONL line shapes.
// Threshold tuning (sweepConfigs) reads only records for the requested
// split; analyzeRun sweeps `dev` only and evaluates held-out `test`
// records afterwards. Malformed or missing answers never crash the
// analyzer: they are treated as empty probability maps (gates abstain).

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
  BASELINE_REFERENCE_MODEL,
  CONFIDENCE_GRID,
  DEFAULT_MODEL,
  MARGIN_GRID,
  MARGIN_TOP2,
  MIN_CONFIDENCE,
  NOUL_GRID,
} from "./config.mjs";
import {
  applyGate,
  applyNoulGate,
  argmax,
  compareMaps,
  mean,
  median,
  percentile,
  ranked,
  routeOutcomeKey,
} from "./metrics.mjs";
import { renderReport } from "./report.mjs";

function byteCompare(a, b) {
  return Buffer.compare(Buffer.from(String(a), "utf8"), Buffer.from(String(b), "utf8"));
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function probMap(value) {
  return isPlainObject(value) ? value : {};
}

function numOrNull(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function numOr0(value) {
  const number = numOrNull(value);
  return number === null ? 0 : number;
}

function rateOrNull(numerator, denominator) {
  return denominator > 0 ? numerator / denominator : null;
}

function divisionOr0(numerator, denominator) {
  return denominator > 0 ? numerator / denominator : 0;
}

function statsOf(values) {
  const list = (Array.isArray(values) ? values : []).filter(
    (value) => typeof value === "number" && Number.isFinite(value),
  );
  return {
    count: list.length,
    mean: mean(list),
    median: median(list),
    p95: percentile(list, 95),
    min: list.length > 0 ? Math.min(...list) : null,
    max: list.length > 0 ? Math.max(...list) : null,
  };
}

// Delta summary over per-instance |Δp| values: mean/max are the reported
// pair, the remaining fields reuse the shared stats helper.
function deltaStats(values) {
  const stats = statsOf(values);
  return {
    count: stats.count,
    mean: stats.mean,
    max: stats.max,
    meanAbsDiff: stats.mean,
    maxAbsDiff: stats.max,
    median: stats.median,
    p95: stats.p95,
    min: stats.min,
  };
}

function isUsableLine(line) {
  return isPlainObject(line) && line.ok !== false && isPlainObject(line.answers);
}

function promptIdOf(line) {
  if (!isPlainObject(line)) return null;
  const id = line.prompt_id ?? line.promptId ?? line.id ?? null;
  return id === null || id === undefined ? null : String(id);
}

function promptMapOf(prompts) {
  const map = new Map();
  for (const prompt of Array.isArray(prompts) ? prompts : []) {
    if (!isPlainObject(prompt)) continue;
    const id = prompt.id ?? prompt.promptId ?? prompt.prompt_id ?? null;
    if (id === null || id === undefined) continue;
    map.set(String(id), {
      id: String(id),
      expected: prompt.expected ?? null,
      split: prompt.split ?? null,
      category: prompt.category ?? null,
    });
  }
  return map;
}

// Confidence mirrors metrics.applyGate: a finite answer confidence wins,
// otherwise the top probability is the confidence.
function choiceInfo(answer) {
  const probabilities = probMap(isPlainObject(answer) ? answer.probabilities : null);
  const order = ranked(probabilities);
  const topEntry = order[0] ?? null;
  const confidence = numOrNull(isPlainObject(answer) ? answer.confidence : null);
  return {
    probabilities,
    top: topEntry ? topEntry[0] : null,
    topProbability: topEntry ? topEntry[1] : 0,
    confidence: confidence === null ? (topEntry ? topEntry[1] : 0) : confidence,
  };
}

function maxDiffLabel(a, b) {
  const left = probMap(a);
  const right = probMap(b);
  const union = [...new Set([...Object.keys(left), ...Object.keys(right)])].sort(byteCompare);
  let bestLabel = null;
  let bestDiff = -1;
  for (const key of union) {
    const diff = Math.abs(numOr0(left[key]) - numOr0(right[key]));
    if (diff > bestDiff) {
      bestDiff = diff;
      bestLabel = key;
    }
  }
  return bestLabel;
}

const DEFAULT_CONFIG_A = { minConfidence: MIN_CONFIDENCE, margin: MARGIN_TOP2 };
const DEFAULT_CONFIG_B = { minConfidence: MIN_CONFIDENCE, margin: MARGIN_TOP2, noulCutoff: 0 };

// gateMetrics scores normalized records `{expected, probabilities,
// confidence, noul}` with a caller-supplied gate. Positive class for
// abstention precision/recall is abstaining; truth-positive is
// expected === "none".
function gateMetrics(records, gateOfRecord) {
  const list = Array.isArray(records) ? records : [];
  let top1Correct = 0;
  let acceptedCorrect = 0;
  let top1PostGateCorrect = 0;
  let abstentions = 0;
  let tp = 0;
  let fp = 0;
  let fn = 0;
  let tn = 0;
  let skillCount = 0;
  let skillCorrect = 0;
  let noneCount = 0;
  let noneCorrect = 0;

  for (const record of list) {
    const gate = gateOfRecord(record);
    const expected = record.expected ?? null;
    const top = gate?.top ?? argmax(record.probabilities);
    const action = gate?.action === "invoke" ? "invoke" : "abstain";
    const picks = Array.isArray(gate?.picks) ? gate.picks : [];
    const isNone = expected === "none";
    const abstain = action === "abstain";

    if (top !== null && top === expected) top1Correct++;
    const accepted = isNone ? abstain : action === "invoke" && picks.includes(expected);
    const top1PostGate = isNone ? abstain : action === "invoke" && top === expected;
    if (accepted) acceptedCorrect++;
    if (top1PostGate) top1PostGateCorrect++;
    if (abstain) abstentions++;

    if (abstain && isNone) tp++;
    else if (abstain && !isNone) fp++;
    else if (!abstain && isNone) fn++;
    else tn++;

    if (isNone) {
      noneCount++;
      if (accepted) noneCorrect++;
    } else if (expected !== null && expected !== undefined) {
      skillCount++;
      if (accepted) skillCorrect++;
    }
  }

  const count = list.length;
  const skillAccuracy = rateOrNull(skillCorrect, skillCount);
  const noneAccuracy = rateOrNull(noneCorrect, noneCount);
  let balancedAccuracy = null;
  if (skillAccuracy !== null && noneAccuracy !== null) {
    balancedAccuracy = 0.5 * (skillAccuracy + noneAccuracy);
  } else if (skillAccuracy !== null) {
    balancedAccuracy = skillAccuracy;
  } else if (noneAccuracy !== null) {
    balancedAccuracy = noneAccuracy;
  }

  const precision = divisionOr0(tp, tp + fp);
  const recall = divisionOr0(tp, tp + fn);
  const f1 = divisionOr0(2 * precision * recall, precision + recall);
  const postGateAcceptedRate = rateOrNull(acceptedCorrect, count);

  return {
    count,
    top1Correct,
    top1Accuracy: rateOrNull(top1Correct, count),
    top1ExactRate: rateOrNull(top1Correct, count),
    postGateAcceptedCorrect: acceptedCorrect,
    postGateAcceptedRate,
    postGateAccepted: postGateAcceptedRate,
    postGateTop1Correct: top1PostGateCorrect,
    postGateTop1Rate: rateOrNull(top1PostGateCorrect, count),
    postGateTop1: rateOrNull(top1PostGateCorrect, count),
    accuracy: postGateAcceptedRate,
    abstentionCount: abstentions,
    abstentionRate: rateOrNull(abstentions, count),
    tp,
    fp,
    fn,
    tn,
    precision,
    recall,
    f1,
    balancedAccuracy,
    skillCount,
    skillCorrect,
    skillAccuracy,
    noneCount,
    noneCorrect,
    noneAccuracy,
  };
}

function gateForConfig(record, arm, config) {
  if (arm === "B") {
    return applyNoulGate({
      choiceAnswer: { probabilities: record.probabilities, confidence: record.confidence },
      noulAnswer: record.noul,
      minConfidence: config.minConfidence,
      margin: config.margin,
      noulCutoff: config.noulCutoff ?? 0,
    });
  }
  return applyGate({
    probabilities: record.probabilities,
    confidence: record.confidence,
    minConfidence: config.minConfidence,
    margin: config.margin,
  });
}

function evaluateConfig(records, arm, config) {
  const metrics = gateMetrics(records, (record) => gateForConfig(record, arm, config));
  const result = {
    arm,
    minConfidence: config.minConfidence,
    margin: config.margin,
    balancedAccuracy: metrics.balancedAccuracy,
    accuracy: metrics.accuracy,
    postGateAcceptedRate: metrics.postGateAcceptedRate,
    skillAccuracy: metrics.skillAccuracy,
    noneAccuracy: metrics.noneAccuracy,
    precision: metrics.precision,
    recall: metrics.recall,
    f1: metrics.f1,
    tp: metrics.tp,
    fp: metrics.fp,
    fn: metrics.fn,
    tn: metrics.tn,
    count: metrics.count,
    abstentionRate: metrics.abstentionRate,
  };
  if (arm === "B") result.noulCutoff = config.noulCutoff;
  return result;
}

// Sort order is mandated: balanced accuracy desc, then higher
// minConfidence, then lower noulCutoff. Arm A configs have no noulCutoff;
// missing/null is treated as 0 so the comparison stays deterministic.
// Only after those keys may margin and plain accuracy break remaining ties.
function compareConfigs(a, b) {
  const balancedA = a.balancedAccuracy ?? -Infinity;
  const balancedB = b.balancedAccuracy ?? -Infinity;
  if (balancedB !== balancedA) return balancedB - balancedA;
  const minConfidenceA = a.minConfidence ?? -Infinity;
  const minConfidenceB = b.minConfidence ?? -Infinity;
  if (minConfidenceB !== minConfidenceA) return minConfidenceB - minConfidenceA;
  const noulA =
    typeof a.noulCutoff === "number" && Number.isFinite(a.noulCutoff) ? a.noulCutoff : 0;
  const noulB =
    typeof b.noulCutoff === "number" && Number.isFinite(b.noulCutoff) ? b.noulCutoff : 0;
  if (noulA !== noulB) return noulA - noulB;
  const marginA = a.margin ?? Infinity;
  const marginB = b.margin ?? Infinity;
  if (marginA !== marginB) return marginA - marginB;
  const accuracyA = a.accuracy ?? -Infinity;
  const accuracyB = b.accuracy ?? -Infinity;
  if (accuracyB !== accuracyA) return accuracyB - accuracyA;
  return 0;
}

function normalizeArmRecord(line, promptMap) {
  const answers = isPlainObject(line?.answers) ? line.answers : {};
  const promptId = promptIdOf(line);
  const prompt = promptId === null ? undefined : promptMap?.get(promptId);
  const info = choiceInfo(isPlainObject(answers.skill) ? answers.skill : null);
  return {
    promptId,
    expected: prompt?.expected ?? line?.expected ?? null,
    split: prompt?.split ?? line?.split ?? null,
    category: prompt?.category ?? line?.category ?? null,
    arm: line?.arm ?? null,
    probabilities: info.probabilities,
    confidence: numOrNull(isPlainObject(answers.skill) ? answers.skill.confidence : null),
    noul: line?.arm === "B" ? numOrNull(answers.scope) : null,
    latencyMs: numOrNull(line?.latency_ms),
    tokens: numOrNull(isPlainObject(line?.usage) ? line.usage.total_input_tokens : null),
    line,
  };
}

function armRecordsFromResponses(responses, prompts) {
  const promptMap = promptMapOf(prompts);
  const byArm = { A: [], B: [] };
  const seen = new Set();
  const list = Array.isArray(responses) ? responses : [];
  list.forEach((line, index) => {
    if (!isUsableLine(line)) return;
    if (line.phase !== undefined && line.phase !== null && line.phase !== "arms") return;
    if (line.arm !== "A" && line.arm !== "B") return;
    const record = normalizeArmRecord(line, promptMap);
    if (record.expected === null || record.expected === undefined) return;
    const key = `${record.arm}:${record.promptId ?? `#${index}`}`;
    if (seen.has(key)) return;
    seen.add(key);
    byArm[record.arm].push(record);
  });
  return byArm;
}

// Grid-search gate configs on records for one split only. Records whose
// prompt is not in `prompts` for that split are never read; when no
// prompts are supplied the response line's own split field is used.
export function sweepConfigs({ responses = [], prompts = [], skills: _skills, split = "dev" } = {}) {
  const promptMap = promptMapOf(prompts);
  const hasPrompts = Array.isArray(prompts) && prompts.length > 0;
  const allowedIds = hasPrompts
    ? new Set(
        prompts
          .filter((p) => isPlainObject(p) && p.split === split)
          .map((p) => String(p.id ?? p.promptId ?? p.prompt_id))
          .filter((id) => id !== "undefined" && id !== "null"),
      )
    : null;

  const byArm = { A: [], B: [] };
  const seen = new Set();
  const list = Array.isArray(responses) ? responses : [];
  list.forEach((line, index) => {
    if (!isUsableLine(line)) return;
    if (line.phase !== undefined && line.phase !== null && line.phase !== "arms") return;
    if (line.arm !== "A" && line.arm !== "B") return;
    const promptId = promptIdOf(line);
    if (allowedIds !== null) {
      if (promptId === null || !allowedIds.has(promptId)) return;
    } else if (split !== null && split !== undefined) {
      const lineSplit = promptMap.get(promptId)?.split ?? line.split ?? null;
      if (lineSplit !== split) return;
    }
    const record = normalizeArmRecord(line, promptMap);
    if (record.expected === null || record.expected === undefined) return;
    const key = `${record.arm}:${record.promptId ?? `#${index}`}`;
    if (seen.has(key)) return;
    seen.add(key);
    byArm[record.arm].push(record);
  });

  const armA = [];
  for (const minConfidence of CONFIDENCE_GRID) {
    for (const margin of MARGIN_GRID) {
      armA.push(evaluateConfig(byArm.A, "A", { minConfidence, margin }));
    }
  }
  const armB = [];
  for (const minConfidence of CONFIDENCE_GRID) {
    for (const margin of MARGIN_GRID) {
      for (const noulCutoff of NOUL_GRID) {
        armB.push(evaluateConfig(byArm.B, "B", { minConfidence, margin, noulCutoff }));
      }
    }
  }
  armA.sort(compareConfigs);
  armB.sort(compareConfigs);
  return {
    armA: byArm.A.length > 0 ? armA : [],
    armB: byArm.B.length > 0 ? armB : [],
  };
}

function pickConfig(bestEntry, fallback) {
  if (!isPlainObject(bestEntry)) return { ...fallback };
  const config = {
    minConfidence: numOrNull(bestEntry.minConfidence) ?? fallback.minConfidence,
    margin: numOrNull(bestEntry.margin) ?? fallback.margin,
  };
  if ("noulCutoff" in fallback) {
    config.noulCutoff = numOrNull(bestEntry.noulCutoff) ?? fallback.noulCutoff;
  }
  return config;
}

function bySplitStats(records, valueOf) {
  const pick = (split) =>
    statsOf(records.filter((r) => r.split === split).map(valueOf));
  return { dev: pick("dev"), test: pick("test") };
}

function analyzeBaseline(lines, baselineMap, model, referenceModel) {
  const records = [];
  const byPromptModel = new Map();
  for (const line of lines) {
    if (line.phase !== "baseline") continue;
    const promptId = promptIdOf(line);
    const prompt = promptId === null ? undefined : baselineMap.get(promptId);
    const info = choiceInfo(isPlainObject(line.answers?.skill) ? line.answers.skill : null);
    const record = {
      promptId,
      model: line.model ?? null,
      expected: prompt?.expected ?? line.expected ?? null,
      probabilities: info.probabilities,
      confidence: info.confidence,
      top: info.top,
      topProbability: info.topProbability,
    };
    records.push(record);
    if (promptId !== null && record.model !== null) {
      if (!byPromptModel.has(promptId)) byPromptModel.set(promptId, new Map());
      const byModel = byPromptModel.get(promptId);
      if (!byModel.has(record.model)) byModel.set(record.model, record);
    }
  }

  const models = [...new Set(records.map((r) => r.model).filter((m) => m !== null))].sort(
    byteCompare,
  );
  const perModel = {};
  for (const modelName of models) {
    const modelRecords = records.filter((r) => r.model === modelName);
    perModel[modelName] = {
      model: modelName,
      ...gateMetrics(modelRecords, (r) => gateForConfig(r, "A", DEFAULT_CONFIG_A)),
    };
  }

  const perPrompt = [...byPromptModel.keys()].sort(byteCompare).map((promptId) => {
    const byModel = byPromptModel.get(promptId);
    const reference = byModel.get(referenceModel) ?? null;
    const candidate = byModel.get(model) ?? null;
    const expected = reference?.expected ?? candidate?.expected ?? null;
    let maxAbsDiff = null;
    let meanAbsDiff = null;
    let bitIdentical = null;
    let maxLabel = null;
    if (reference && candidate) {
      const compared = compareMaps(reference.probabilities, candidate.probabilities);
      maxAbsDiff = compared.maxAbsDiff;
      meanAbsDiff = compared.meanAbsDiff;
      bitIdentical = compared.bitIdentical;
      maxLabel = maxDiffLabel(reference.probabilities, candidate.probabilities);
    }
    const side = (record, modelName) =>
      record
        ? {
            model: modelName,
            top: record.top,
            confidence: record.confidence,
            topProbability: record.topProbability,
          }
        : { model: modelName, top: null, confidence: null, topProbability: null };
    return {
      promptId,
      expected,
      reference: side(reference, referenceModel),
      candidate: side(candidate, model),
      max_abs_diff: maxAbsDiff,
      max_diff_label: maxLabel,
      mean_abs_diff: meanAbsDiff,
      bitIdentical,
    };
  });

  return { perModel, perPrompt };
}

function analyzeDeterminism(lines, baselineMap) {
  const byPrompt = new Map();
  for (const line of lines) {
    if (line.phase !== "determinism") continue;
    const promptId = promptIdOf(line);
    if (promptId === null) continue;
    if (!byPrompt.has(promptId)) byPrompt.set(promptId, new Map());
    const byVariant = byPrompt.get(promptId);
    if (byVariant.has(line.variant)) continue;
    const prompt = baselineMap.get(promptId);
    byVariant.set(line.variant, {
      ...choiceInfo(isPlainObject(line.answers?.skill) ? line.answers.skill : null),
      expected: prompt?.expected ?? line.expected ?? null,
    });
  }

  const perPrompt = [];
  const repeatPairs = [];
  const reversePairs = [];
  for (const promptId of [...byPrompt.keys()].sort(byteCompare)) {
    const byVariant = byPrompt.get(promptId);
    const original = byVariant.get("original") ?? null;
    const repeat = byVariant.get("repeat") ?? null;
    const reverse = byVariant.get("reverse") ?? null;
    const side = (record) =>
      record ? { top: record.top, confidence: record.confidence } : null;
    const pairDiff = (variantRecord) =>
      original && variantRecord ? compareMaps(original.probabilities, variantRecord.probabilities) : null;
    const repeatDiff = pairDiff(repeat);
    const reverseDiff = pairDiff(reverse);
    if (original && repeat && repeatDiff) {
      repeatPairs.push({ diff: repeatDiff, flipped: original.top !== repeat.top });
    }
    if (original && reverse && reverseDiff) {
      reversePairs.push({ diff: reverseDiff, flipped: original.top !== reverse.top });
    }
    perPrompt.push({
      promptId,
      expected: original?.expected ?? repeat?.expected ?? reverse?.expected ?? null,
      original: side(original),
      repeat: side(repeat),
      reverse: side(reverse),
      repeatDiff,
      reverseDiff,
    });
  }

  const summarize = (pairs) => ({
    count: pairs.length,
    bitIdenticalCount: pairs.filter((p) => p.diff.bitIdentical).length,
    bitIdenticalRate: rateOrNull(pairs.filter((p) => p.diff.bitIdentical).length, pairs.length),
    meanAbsDiff:
      pairs.length > 0 ? mean(pairs.map((p) => p.diff.meanAbsDiff)) : null,
    maxAbsDiff:
      pairs.length > 0 ? Math.max(...pairs.map((p) => p.diff.maxAbsDiff)) : null,
    top1FlipCount: pairs.filter((p) => p.flipped).length,
    top1FlipRate: rateOrNull(pairs.filter((p) => p.flipped).length, pairs.length),
  });

  return { repeat: summarize(repeatPairs), reverse: summarize(reversePairs), perPrompt };
}

function aliasIndexOf(aliasKey, aliasKeysList) {
  const listed = Array.isArray(aliasKeysList) ? aliasKeysList.indexOf(aliasKey) : -1;
  if (listed >= 0) return listed;
  const match = /^o(\d+)$/.exec(String(aliasKey));
  return match ? Number.parseInt(match[1], 10) - 1 : -1;
}

function mapAliasProbs(probabilities, labelOrder, aliasKeysList) {
  const out = {};
  for (const [key, value] of Object.entries(probMap(probabilities))) {
    const index = aliasIndexOf(key, aliasKeysList);
    const label = index >= 0 && index < labelOrder.length ? labelOrder[index] : null;
    if (label !== null) out[label] = value;
  }
  return out;
}

function aliasKeysFor(size) {
  return Array.from({ length: size }, (_, i) => `o${String(i + 1).padStart(2, "0")}`);
}

function analyzeKeychannel(lines, expandedMap) {
  const perPrompt = [];
  const pairNames = ["realVsAliasId", "aliasIdVsAliasDesc", "realVsAliasDesc"];
  const pairData = Object.fromEntries(
    pairNames.map((name) => [name, { diffs: [], changes: 0 }]),
  );

  const seen = new Set();
  for (const line of lines) {
    if (line.phase !== "keychannel") continue;
    const promptId = promptIdOf(line);
    if (promptId === null || seen.has(promptId)) continue;
    seen.add(promptId);
    const prompt = expandedMap.get(promptId);
    const answers = isPlainObject(line.answers) ? line.answers : {};
    const realProbs = probMap(isPlainObject(answers.real) ? answers.real.probabilities : null);
    const labelOrder =
      Array.isArray(line.meta?.label_order) && line.meta.label_order.length > 0
        ? line.meta.label_order.map(String)
        : Object.keys(realProbs).sort(byteCompare);
    const aliasKeysList =
      Array.isArray(line.meta?.alias_keys) && line.meta.alias_keys.length > 0
        ? line.meta.alias_keys.map(String)
        : aliasKeysFor(labelOrder.length);
    const aliasIdProbs = mapAliasProbs(
      isPlainObject(answers.alias_id) ? answers.alias_id.probabilities : null,
      labelOrder,
      aliasKeysList,
    );
    const aliasDescProbs = mapAliasProbs(
      isPlainObject(answers.alias_desc) ? answers.alias_desc.probabilities : null,
      labelOrder,
      aliasKeysList,
    );
    const mapped = {
      real: realProbs,
      alias_id: aliasIdProbs,
      alias_desc: aliasDescProbs,
    };
    const tops = {
      real: argmax(mapped.real),
      alias_id: argmax(mapped.alias_id),
      alias_desc: argmax(mapped.alias_desc),
    };
    const pairDefs = {
      realVsAliasId: ["real", "alias_id"],
      aliasIdVsAliasDesc: ["alias_id", "alias_desc"],
      realVsAliasDesc: ["real", "alias_desc"],
    };
    const pairResults = {};
    for (const name of pairNames) {
      const [left, right] = pairDefs[name];
      const diff = compareMaps(mapped[left], mapped[right]);
      const changed = tops[left] !== tops[right];
      pairResults[name] = { ...diff, topChanged: changed };
      pairData[name].diffs.push(diff);
      if (changed) pairData[name].changes++;
    }
    perPrompt.push({
      promptId,
      expected: prompt?.expected ?? line.expected ?? null,
      split: prompt?.split ?? line.split ?? null,
      realTop: tops.real,
      aliasIdTop: tops.alias_id,
      aliasDescTop: tops.alias_desc,
      pairs: pairResults,
    });
  }
  perPrompt.sort((a, b) => byteCompare(a.promptId, b.promptId));

  const pairs = {};
  for (const name of pairNames) {
    const { diffs, changes } = pairData[name];
    pairs[name] = {
      count: diffs.length,
      top1ChangeCount: changes,
      top1ChangeRate: rateOrNull(changes, diffs.length),
      bitIdenticalCount: diffs.filter((d) => d.bitIdentical).length,
      bitIdenticalRate: rateOrNull(diffs.filter((d) => d.bitIdentical).length, diffs.length),
      meanAbsDiff: diffs.length > 0 ? mean(diffs.map((d) => d.meanAbsDiff)) : null,
      maxAbsDiff: diffs.length > 0 ? Math.max(...diffs.map((d) => d.maxAbsDiff)) : null,
    };
  }

  return { pairs, perPrompt };
}

function mapRotationProbs(probabilities, labelOrder, rotation) {
  const out = {};
  const size = labelOrder.length;
  for (const [key, value] of Object.entries(probMap(probabilities))) {
    const match = /^o(\d+)$/.exec(String(key));
    const aliasIndex = match ? Number.parseInt(match[1], 10) - 1 : -1;
    let label = key;
    if (aliasIndex >= 0 && size > 0) label = labelOrder[(aliasIndex + rotation) % size];
    out[label] = value;
  }
  return out;
}

function rotationLabelOrder(line, firstMappedFallback) {
  if (Array.isArray(line?.meta?.label_order) && line.meta.label_order.length > 0) {
    return line.meta.label_order.map(String);
  }
  return firstMappedFallback;
}

function analyzeRotationArm({ arm, lines, expandedMap, baselineAByPrompt, bestConfigB }) {
  const promptLines = new Map();
  for (const line of lines) {
    if (line.phase !== "rotation" || line.arm !== arm) continue;
    const promptId = promptIdOf(line);
    if (promptId === null || promptLines.has(promptId)) continue;
    promptLines.set(promptId, line);
  }

  const perPrompt = [];
  let promptsWithMultiple = 0;
  let anyFlipCount = 0;
  let pairwiseTotal = 0;
  let pairwiseFlips = 0;
  let postGateAnyFlipCount = 0;
  let postGatePairwiseTotal = 0;
  let postGatePairwiseFlips = 0;
  let skillSkill = 0;
  let skillNone = 0;
  const topDeltas = [];
  const runnerDeltas = [];
  const noneDeltas = [];
  const flippedConfidences = [];
  const stableConfidences = [];
  const flippedMargins = [];
  const stableMargins = [];
  const noneMassValues = [];

  for (const promptId of [...promptLines.keys()].sort(byteCompare)) {
    const line = promptLines.get(promptId);
    const prompt = expandedMap.get(promptId);
    const answers = isPlainObject(line.answers) ? line.answers : {};
    const rotationKeys = Object.keys(answers)
      .filter((key) => /^r\d+$/.test(key))
      .sort((a, b) => Number.parseInt(a.slice(1), 10) - Number.parseInt(b.slice(1), 10));

    // Fallback label order when meta is absent: alias keys of rotation 0
    // mapped onto themselves (tops stay alias keys, never crashes).
    let labelOrder = rotationLabelOrder(
      line,
      rotationKeys.length > 0
        ? Object.keys(probMap(answers[rotationKeys[0]]?.probabilities)).sort(byteCompare)
        : [],
    );

    const scope = numOrNull(answers.scope);
    const scopeOut = arm === "B" && scope !== null ? 1 - scope : null;

    const rotations = rotationKeys.map((key) => {
      const rotation = Number.parseInt(key.slice(1), 10);
      const answer = isPlainObject(answers[key]) ? answers[key] : null;
      const mapped = mapRotationProbs(answer?.probabilities, labelOrder, rotation);
      const order = ranked(mapped);
      const topEntry = order[0] ?? null;
      const runnerEntry = order[1] ?? null;
      const confidenceValue = numOrNull(answer?.confidence);
      const confidence = confidenceValue === null ? (topEntry ? topEntry[1] : 0) : confidenceValue;
      const margin = topEntry && runnerEntry ? topEntry[1] - runnerEntry[1] : null;
      const gate =
        arm === "B"
          ? applyNoulGate({
              choiceAnswer: { probabilities: mapped, confidence },
              noulAnswer: scope,
              minConfidence: bestConfigB.minConfidence,
              margin: bestConfigB.margin,
              noulCutoff: bestConfigB.noulCutoff ?? 0,
            })
          : applyGate({
              probabilities: mapped,
              confidence,
              minConfidence: DEFAULT_CONFIG_A.minConfidence,
              margin: DEFAULT_CONFIG_A.margin,
            });
      return {
        rotation,
        key,
        mapped,
        top: topEntry ? topEntry[0] : null,
        confidence,
        margin,
        postGateKey: routeOutcomeKey(gate),
      };
    });

    // Baseline labels: Arm A baseline (arms phase) when available, else
    // this arm's rotation 0 mapped probabilities.
    const baselineRecord = baselineAByPrompt.get(promptId) ?? null;
    const baselineProbs =
      baselineRecord && Object.keys(baselineRecord.probabilities).length > 0
        ? baselineRecord.probabilities
        : rotations.length > 0
          ? rotations[0].mapped
          : {};
    const baselineOrder = ranked(baselineProbs);
    const baselineSkills = baselineOrder.filter(([label]) => label !== "none");
    const topSkillLabel =
      baselineSkills[0]?.[0] ?? baselineOrder[0]?.[0] ?? null;
    const runnerSkillLabel =
      baselineSkills[1]?.[0] ?? baselineOrder[1]?.[0] ?? null;
    const overallTopLabel = baselineOrder[0]?.[0] ?? null;
    const overallRunnerLabel = baselineOrder[1]?.[0] ?? null;

    const labelMean = (label) => {
      if (label === null || rotations.length === 0) return null;
      if (arm === "B" && label === "none") return scopeOut;
      return mean(rotations.map((r) => numOr0(r.mapped[label])));
    };
    const meanTopSkill = labelMean(topSkillLabel);
    const meanRunnerSkill = labelMean(runnerSkillLabel);
    const meanNone =
      arm === "B" ? scopeOut : labelMean("none");

    const promptTopDeltas = [];
    const promptRunnerDeltas = [];
    const promptNoneDeltas = [];
    for (const entry of rotations) {
      if (topSkillLabel !== null && meanTopSkill !== null) {
        const delta = Math.abs(numOr0(entry.mapped[topSkillLabel]) - meanTopSkill);
        promptTopDeltas.push(delta);
        topDeltas.push(delta);
      }
      if (runnerSkillLabel !== null && meanRunnerSkill !== null) {
        const delta = Math.abs(numOr0(entry.mapped[runnerSkillLabel]) - meanRunnerSkill);
        promptRunnerDeltas.push(delta);
        runnerDeltas.push(delta);
      }
      if (arm === "B") {
        if (scopeOut !== null) {
          const delta = Math.abs(scopeOut - scopeOut);
          promptNoneDeltas.push(delta);
          noneDeltas.push(delta);
        }
      } else if (meanNone !== null) {
        const delta = Math.abs(numOr0(entry.mapped.none) - meanNone);
        promptNoneDeltas.push(delta);
        noneDeltas.push(delta);
        noneMassValues.push(numOr0(entry.mapped.none));
      }
    }
    if (arm === "B" && scopeOut !== null) noneMassValues.push(scopeOut);

    let promptPairwiseFlips = 0;
    let promptPairwiseTotal = 0;
    let promptSkillSkill = 0;
    let promptSkillNone = 0;
    let promptPostGateFlips = 0;
    for (let i = 0; i < rotations.length; i++) {
      for (let j = i + 1; j < rotations.length; j++) {
        promptPairwiseTotal++;
        pairwiseTotal++;
        if (rotations[i].top !== rotations[j].top) {
          promptPairwiseFlips++;
          pairwiseFlips++;
          const oneNone = rotations[i].top === "none" || rotations[j].top === "none";
          if (oneNone) {
            promptSkillNone++;
            skillNone++;
          } else if (rotations[i].top !== null && rotations[j].top !== null) {
            promptSkillSkill++;
            skillSkill++;
          }
        }
        if (rotations[i].postGateKey !== rotations[j].postGateKey) {
          promptPostGateFlips++;
          postGatePairwiseFlips++;
        }
      }
    }
    postGatePairwiseTotal += promptPairwiseTotal;

    const distinctTops = new Set(rotations.map((r) => r.top));
    const distinctPostGate = new Set(rotations.map((r) => r.postGateKey));
    const anyFlip = rotations.length >= 2 && distinctTops.size > 1;
    const postGateAnyFlip = rotations.length >= 2 && distinctPostGate.size > 1;
    if (rotations.length >= 2) {
      promptsWithMultiple++;
      if (anyFlip) anyFlipCount++;
      if (postGateAnyFlip) postGateAnyFlipCount++;
    }
    for (const entry of rotations) {
      if (anyFlip) {
        flippedConfidences.push(entry.confidence);
        if (entry.margin !== null) flippedMargins.push(entry.margin);
      } else {
        stableConfidences.push(entry.confidence);
        if (entry.margin !== null) stableMargins.push(entry.margin);
      }
    }

    perPrompt.push({
      promptId,
      expected: prompt?.expected ?? line.expected ?? null,
      split: prompt?.split ?? line.split ?? null,
      baselineTopSkill: topSkillLabel,
      baselineRunnerUp: runnerSkillLabel,
      baselineTop1: overallTopLabel,
      baselineRunnerUpOverall: overallRunnerLabel,
      rotations: rotations.map((r) => ({
        rotation: r.rotation,
        top: r.top,
        confidence: r.confidence,
        margin: r.margin,
        postGateKey: r.postGateKey,
      })),
      anyFlip,
      pairwiseFlips: promptPairwiseFlips,
      pairwiseTotal: promptPairwiseTotal,
      flipTypes: { skill_skill: promptSkillSkill, skill_none: promptSkillNone },
      postGateAnyFlip,
      postGatePairwiseFlips: promptPostGateFlips,
      deltaP: {
        top1Skill: deltaStats(promptTopDeltas),
        runnerUp: deltaStats(promptRunnerDeltas),
        none: deltaStats(promptNoneDeltas),
      },
      labelMeans: {
        top1Skill: meanTopSkill,
        runnerUp: meanRunnerSkill,
        none: meanNone,
      },
      meanNoneProb: meanNone,
      scopeOut,
      scopeOutGapVsArmA: null,
    });
  }

  return {
    arm,
    promptCount: perPrompt.length,
    promptsWithMultipleRotations: promptsWithMultiple,
    rotationsPerPrompt: perPrompt[0]?.rotations?.length ?? 0,
    rotationIndices: (perPrompt[0]?.rotations ?? []).map((r) => r.rotation),
    anyFlipPromptCount: anyFlipCount,
    anyFlipRate: rateOrNull(anyFlipCount, promptsWithMultiple),
    pairwiseTotal,
    pairwiseFlips,
    pairwiseFlipRate: rateOrNull(pairwiseFlips, pairwiseTotal),
    flipTypes: { skill_skill: skillSkill, skill_none: skillNone },
    postGateAnyFlipPromptCount: postGateAnyFlipCount,
    postGateAnyFlipRate: rateOrNull(postGateAnyFlipCount, promptsWithMultiple),
    postGatePairwiseTotal,
    postGatePairwiseFlips,
    postGatePairwiseFlipRate: rateOrNull(postGatePairwiseFlips, postGatePairwiseTotal),
    deltaP: {
      top1Skill: deltaStats(topDeltas),
      runnerUp: deltaStats(runnerDeltas),
      none: deltaStats(noneDeltas),
    },
    confidence: {
      flipped: statsOf(flippedConfidences),
      stable: statsOf(stableConfidences),
    },
    margin: {
      flipped: statsOf(flippedMargins),
      stable: statsOf(stableMargins),
    },
    noneMass: statsOf(noneMassValues),
    noneScopeOutGapVsArmA: null,
    perPrompt,
  };
}

function datasetSummary({ baselineEntries, expandedEntries, usable }) {
  let entries = expandedEntries;
  if (!entries || entries.length === 0) {
    const derived = new Map();
    for (const line of usable) {
      const promptId = promptIdOf(line);
      if (promptId === null || line.split === null || line.split === undefined) continue;
      if (["arms", "keychannel", "rotation"].includes(line.phase) && !derived.has(promptId)) {
        derived.set(promptId, {
          id: promptId,
          expected: line.expected ?? null,
          split: line.split,
        });
      }
    }
    entries = [...derived.values()];
  }
  const list = Array.isArray(entries) ? entries : [];
  const dev = list.filter((e) => e.split === "dev");
  const testEntries = list.filter((e) => e.split === "test");
  return {
    baselineCount: Array.isArray(baselineEntries) ? baselineEntries.length : 0,
    expandedCount: list.length,
    devCount: dev.length,
    testCount: testEntries.length,
    devNoneCount: dev.filter((e) => e.expected === "none").length,
    testNoneCount: testEntries.filter((e) => e.expected === "none").length,
    totalNoneCount: list.filter((e) => e.expected === "none").length,
  };
}

export function analyzeRun({
  responses = [],
  baseline = [],
  expanded = [],
  skills = [],
  model = DEFAULT_MODEL,
  referenceModel = BASELINE_REFERENCE_MODEL,
} = {}) {
  const lines = (Array.isArray(responses) ? responses : []).filter(isPlainObject);
  const usable = lines.filter(isUsableLine);
  const baselineMap = promptMapOf(baseline);
  const expandedMap = promptMapOf(expanded);

  const byPhase = {};
  for (const line of lines) {
    const phase = typeof line.phase === "string" ? line.phase : "unknown";
    byPhase[phase] = (byPhase[phase] ?? 0) + 1;
  }

  const baselineSection = analyzeBaseline(usable, baselineMap, model, referenceModel);
  const determinismSection = analyzeDeterminism(usable, baselineMap);
  const keychannelSection = analyzeKeychannel(usable, expandedMap);

  // Arms records and the dev-only sweep come before rotation metrics,
  // because Arm B rotation post-gate outcomes use the dev-best config.
  const armRecords = armRecordsFromResponses(usable, expanded);
  const sweepDev = sweepConfigs({ responses: usable, prompts: expanded, skills, split: "dev" });
  const bestAEntry = sweepDev.armA[0] ?? null;
  const bestBEntry = sweepDev.armB[0] ?? null;
  const bestConfigA = pickConfig(bestAEntry, DEFAULT_CONFIG_A);
  const bestConfigB = pickConfig(bestBEntry, DEFAULT_CONFIG_B);

  const armsSection = { A: null, B: null, comparison: {} };
  for (const arm of ["A", "B"]) {
    const records = armRecords[arm];
    const defaultConfig = arm === "B" ? DEFAULT_CONFIG_B : DEFAULT_CONFIG_A;
    const bestConfig = arm === "B" ? bestConfigB : bestConfigA;
    const subset = (split) =>
      split === "all" ? records : records.filter((r) => r.split === split);
    const metricsFor = (subsetRecords, config) =>
      gateMetrics(subsetRecords, (r) => gateForConfig(r, arm, config));
    const noneMassOf = (r) =>
      arm === "B"
        ? r.noul === null
          ? null
          : 1 - r.noul
        : numOrNull(r.probabilities?.none);
    armsSection[arm] = {
      arm,
      count: records.length,
      default: {
        all: metricsFor(subset("all"), defaultConfig),
        dev: metricsFor(subset("dev"), defaultConfig),
        test: metricsFor(subset("test"), defaultConfig),
      },
      bestDevConfig: arm === "B" ? bestBEntry : bestAEntry,
      best: {
        all: metricsFor(subset("all"), bestConfig),
        dev: metricsFor(subset("dev"), bestConfig),
        test: metricsFor(subset("test"), bestConfig),
      },
      heldOutTest: {
        default: metricsFor(subset("test"), defaultConfig),
        best: metricsFor(subset("test"), bestConfig),
      },
      noneMass: statsOf(records.map(noneMassOf)),
      noneMassBySplit: bySplitStats(records, noneMassOf),
      latency: statsOf(records.map((r) => r.latencyMs)),
      latencyBySplit: bySplitStats(records, (r) => r.latencyMs),
      tokens: statsOf(records.map((r) => r.tokens)),
      tokensBySplit: bySplitStats(records, (r) => r.tokens),
    };
  }
  const sub = (a, b) =>
    typeof a === "number" && Number.isFinite(a) && typeof b === "number" && Number.isFinite(b)
      ? a - b
      : null;
  const latencyP95Delta = sub(armsSection.B.latency.p95, armsSection.A.latency.p95);
  armsSection.comparison = {
    latencyMeanDeltaBA: sub(armsSection.B.latency.mean, armsSection.A.latency.mean),
    latencyMedianDeltaBA: sub(armsSection.B.latency.median, armsSection.A.latency.median),
    latencyP95DeltaBA: latencyP95Delta,
    latencyP95DeltaPercentBA:
      latencyP95Delta !== null &&
      typeof armsSection.A.latency.p95 === "number" &&
      armsSection.A.latency.p95 !== 0
        ? latencyP95Delta / armsSection.A.latency.p95
        : null,
    tokenMeanDeltaBA: sub(armsSection.B.tokens.mean, armsSection.A.tokens.mean),
    tokenMedianDeltaBA: sub(armsSection.B.tokens.median, armsSection.A.tokens.median),
    tokenP95DeltaBA: sub(armsSection.B.tokens.p95, armsSection.A.tokens.p95),
    noneMassMeanDeltaBA: sub(armsSection.B.noneMass.mean, armsSection.A.noneMass.mean),
  };

  const baselineAByPrompt = new Map();
  for (const record of armRecords.A) {
    if (record.promptId !== null && !baselineAByPrompt.has(record.promptId)) {
      baselineAByPrompt.set(record.promptId, record);
    }
  }
  const rotationA = analyzeRotationArm({
    arm: "A",
    lines: usable,
    expandedMap,
    baselineAByPrompt,
    bestConfigB,
  });
  const rotationB = analyzeRotationArm({
    arm: "B",
    lines: usable,
    expandedMap,
    baselineAByPrompt,
    bestConfigB,
  });
  // Arm B scope-out gap: |scope-out(1 - noul) - Arm A rotation-mean none|
  // per prompt, the separate Arm B none-mass comparison across arms.
  const aMeanNoneByPrompt = new Map(
    rotationA.perPrompt.map((p) => [p.promptId, p.meanNoneProb]),
  );
  const gapValues = [];
  for (const prompt of rotationB.perPrompt) {
    const aMean = aMeanNoneByPrompt.get(prompt.promptId);
    if (prompt.scopeOut !== null && typeof aMean === "number" && Number.isFinite(aMean)) {
      const gap = Math.abs(prompt.scopeOut - aMean);
      prompt.scopeOutGapVsArmA = gap;
      gapValues.push(gap);
    }
  }
  rotationB.noneScopeOutGapVsArmA = statsOf(gapValues);

  const dataset = datasetSummary({
    baselineEntries: baseline,
    expandedEntries: expanded,
    usable,
  });

  const thresholdAudit = {
    dataset,
    tuningSplit: "dev",
    sweep: sweepDev,
    best: { A: bestAEntry, B: bestBEntry },
    recommended: { A: bestAEntry, B: bestBEntry },
    defaultConfig: { A: { ...DEFAULT_CONFIG_A }, B: { ...DEFAULT_CONFIG_B } },
    heldOutTest: {
      A: armsSection.A.heldOutTest,
      B: armsSection.B.heldOutTest,
    },
  };

  return {
    model,
    referenceModel,
    counts: {
      total: lines.length,
      usable: usable.length,
      errors: lines.filter((l) => l.ok === false).length,
      byPhase,
    },
    dataset,
    baseline: baselineSection,
    determinism: determinismSection,
    keychannel: keychannelSection,
    rotation: { A: rotationA, B: rotationB },
    arms: armsSection,
    thresholdAudit,
  };
}

async function readJsonFile(path) {
  return JSON.parse(await readFile(path, "utf8"));
}

export async function writeAnalysis({
  responsesPath,
  baselinePath,
  expandedPath,
  skillsPath,
  outDir,
  model,
  referenceModel,
} = {}) {
  if (typeof responsesPath !== "string" || responsesPath.length === 0) {
    throw new Error("writeAnalysis requires responsesPath");
  }
  if (typeof outDir !== "string" || outDir.length === 0) {
    throw new Error("writeAnalysis requires outDir");
  }
  const [responsesText, baselineData, expandedData, skillsData] = await Promise.all([
    readFile(responsesPath, "utf8"),
    baselinePath ? readJsonFile(baselinePath) : Promise.resolve([]),
    expandedPath ? readJsonFile(expandedPath) : Promise.resolve([]),
    skillsPath ? readJsonFile(skillsPath) : Promise.resolve([]),
  ]);
  const responses = [];
  for (const rawLine of responsesText.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    try {
      responses.push(JSON.parse(trimmed));
    } catch {
      // Skip a malformed JSONL line instead of crashing the analysis.
    }
  }
  const summary = analyzeRun({
    responses,
    baseline: Array.isArray(baselineData) ? baselineData : [],
    expanded: Array.isArray(expandedData) ? expandedData : [],
    skills: Array.isArray(skillsData) ? skillsData : [],
    model,
    referenceModel,
  });
  const report = renderReport(summary);
  await mkdir(outDir, { recursive: true });
  await writeFile(join(outDir, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`, "utf8");
  await writeFile(join(outDir, "report.md"), report, "utf8");
  return { summary, report };
}
