import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { BASELINE_REFERENCE_MODEL, DEFAULT_MODEL } from "../lib/config.mjs";
import { buildRequests } from "../lib/requests.mjs";
import { analyzeRun, sweepConfigs, writeAnalysis } from "../lib/analyze.mjs";
import { renderReport } from "../lib/report.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const SECRET_KEY = "SECRET_KEY_XYZ_999";
const FINAL_SENTENCE =
  "This evaluation does not change production code by itself. All recommendations require human review.";

const skills = [
  { id: "alpha", description: "Alpha skill criteria" },
  { id: "beta", description: "Beta skill criteria" },
  { id: "gamma", description: "Gamma skill criteria" },
];

const baseline = [
  { id: "B01", prompt: "alpha prompt", expected: "alpha" },
  { id: "B02", prompt: "beta prompt", expected: "beta" },
  { id: "B03", prompt: "none prompt", expected: "none" },
];

const expanded = [
  { id: "E01", prompt: "alpha dev", expected: "alpha", split: "dev", category: "clear" },
  { id: "E02", prompt: "none dev", expected: "none", split: "dev", category: "none" },
  { id: "E03", prompt: "beta test", expected: "beta", split: "test", category: "clear" },
  { id: "E04", prompt: "none test", expected: "none", split: "test", category: "none" },
];

function approx(actual, expected, message = "") {
  assert.equal(typeof actual, "number", `${message} expected number, got ${actual}`);
  assert.ok(
    Math.abs(actual - expected) < 1e-9,
    `${message} expected ${expected}, got ${actual}`,
  );
}

function topChoice(probs) {
  const entries = Object.entries(probs).sort((a, b) => {
    if (b[1] !== a[1]) return b[1] - a[1];
    return Buffer.compare(Buffer.from(a[0], "utf8"), Buffer.from(b[0], "utf8"));
  });
  return entries[0] ? entries[0][0] : null;
}

function choice(probs, confidence) {
  return { choice: topChoice(probs), probabilities: { ...probs }, confidence };
}

function lineFromSpec(spec, answers, extra = {}) {
  return {
    request_id: spec.id,
    phase: spec.phase,
    model: spec.model,
    prompt_id: spec.promptId,
    split: spec.split,
    category: spec.category,
    expected: spec.expected,
    arm: spec.arm,
    variant: spec.variant,
    meta: spec.meta,
    ok: true,
    http_status: 200,
    answers,
    usage: { total_input_tokens: extra.tokens ?? 100 },
    latency_ms: extra.latency ?? 100,
    attempts: 1,
    error: null,
    request_sha256: "fake-sha",
  };
}

function findSpec(specs, pred, label) {
  const spec = specs.find(pred);
  assert.ok(spec, `missing spec ${label}`);
  return spec;
}

function aliasProbsFromLabelMap(labelMap, labelOrder) {
  const out = {};
  labelOrder.forEach((label, index) => {
    out[`o${String(index + 1).padStart(2, "0")}`] = labelMap[label] ?? 0;
  });
  return out;
}

function rotationProbsFromLabelMap(labelMap, labelOrder, rotation) {
  const out = {};
  const size = labelOrder.length;
  for (let slot = 0; slot < size; slot++) {
    const label = labelOrder[(slot + rotation) % size];
    out[`o${String(slot + 1).padStart(2, "0")}`] = labelMap[label] ?? 0;
  }
  return out;
}

function buildSynthetic() {
  const specs = buildRequests({
    baseline,
    expanded,
    skills,
    model: DEFAULT_MODEL,
    baselineReferenceModel: BASELINE_REFERENCE_MODEL,
  });
  const responses = [];
  const add = (pred, label, answers, extra) =>
    responses.push(lineFromSpec(findSpec(specs, pred, label), answers, extra));

  // --- baseline replay ---
  const baselineAnswers = {
    B01: {
      [BASELINE_REFERENCE_MODEL]: [{ alpha: 0.8, beta: 0.1, gamma: 0.05, none: 0.05 }, 0.8],
      [DEFAULT_MODEL]: [{ alpha: 0.6, beta: 0.3, gamma: 0.05, none: 0.05 }, 0.6],
    },
    B02: {
      [BASELINE_REFERENCE_MODEL]: [{ beta: 0.5, alpha: 0.4, gamma: 0.05, none: 0.05 }, 0.5],
      [DEFAULT_MODEL]: [{ alpha: 0.5, beta: 0.45, gamma: 0.025, none: 0.025 }, 0.45],
    },
    B03: {
      [BASELINE_REFERENCE_MODEL]: [{ none: 0.6, alpha: 0.3, beta: 0.05, gamma: 0.05 }, 0.6],
      [DEFAULT_MODEL]: [{ none: 0.4, alpha: 0.35, beta: 0.15, gamma: 0.1 }, 0.4],
    },
  };
  for (const [promptId, byModel] of Object.entries(baselineAnswers)) {
    for (const [model, [probs, confidence]] of Object.entries(byModel)) {
      add(
        (s) => s.phase === "baseline" && s.promptId === promptId && s.model === model,
        `baseline ${promptId} ${model}`,
        { skill: choice(probs, confidence) },
      );
    }
  }

  // --- determinism ---
  const determinismAnswers = {
    B01: {
      original: [{ alpha: 0.8, beta: 0.1, gamma: 0.05, none: 0.05 }, 0.8],
      repeat: [{ alpha: 0.8, beta: 0.1, gamma: 0.05, none: 0.05 }, 0.8],
      reverse: [{ alpha: 0.7, beta: 0.2, gamma: 0.05, none: 0.05 }, 0.7],
    },
    B02: {
      original: [{ beta: 0.6, alpha: 0.3, gamma: 0.05, none: 0.05 }, 0.6],
      repeat: [{ beta: 0.55, alpha: 0.35, gamma: 0.05, none: 0.05 }, 0.55],
      reverse: [{ beta: 0.6, alpha: 0.3, gamma: 0.05, none: 0.05 }, 0.6],
    },
    B03: {
      original: [{ none: 0.7, alpha: 0.2, beta: 0.05, gamma: 0.05 }, 0.7],
      repeat: [{ alpha: 0.5, none: 0.4, beta: 0.05, gamma: 0.05 }, 0.5],
      reverse: [{ none: 0.65, alpha: 0.25, beta: 0.05, gamma: 0.05 }, 0.65],
    },
  };
  for (const [promptId, byVariant] of Object.entries(determinismAnswers)) {
    for (const [variant, [probs, confidence]] of Object.entries(byVariant)) {
      add(
        (s) => s.phase === "determinism" && s.promptId === promptId && s.variant === variant,
        `determinism ${promptId} ${variant}`,
        { skill: choice(probs, confidence) },
      );
    }
  }

  // --- keychannel ---
  const keyRaw = {
    E01: {
      real: [{ alpha: 0.7, beta: 0.2, gamma: 0.05, none: 0.05 }, 0.7],
      alias: [{ beta: 0.6, alpha: 0.3, gamma: 0.05, none: 0.05 }, 0.6],
    },
    E02: {
      real: [{ none: 0.7, alpha: 0.2, beta: 0.05, gamma: 0.05 }, 0.7],
      alias: [{ none: 0.7, alpha: 0.2, beta: 0.05, gamma: 0.05 }, 0.7],
    },
    E03: {
      real: [{ beta: 0.7, alpha: 0.2, gamma: 0.05, none: 0.05 }, 0.7],
      alias: [{ beta: 0.7, alpha: 0.2, gamma: 0.05, none: 0.05 }, 0.7],
    },
    E04: {
      real: [{ none: 0.6, alpha: 0.3, beta: 0.05, gamma: 0.05 }, 0.6],
      alias: [{ none: 0.6, alpha: 0.3, beta: 0.05, gamma: 0.05 }, 0.6],
    },
  };
  for (const [promptId, variants] of Object.entries(keyRaw)) {
    const spec = findSpec(
      specs,
      (s) => s.phase === "keychannel" && s.promptId === promptId,
      `keychannel ${promptId}`,
    );
    const labelOrder = spec.meta.label_order;
    const [realProbs, realConf] = variants.real;
    const [aliasMap, aliasConf] = variants.alias;
    const aliasProbs = aliasProbsFromLabelMap(aliasMap, labelOrder);
    responses.push(
      lineFromSpec(spec, {
        real: choice(realProbs, realConf),
        alias_id: choice(aliasProbs, aliasConf),
        alias_desc: choice(aliasProbs, aliasConf),
      }),
    );
  }

  // --- arms ---
  const armsRaw = {
    E01: {
      A: [{ alpha: 0.8, beta: 0.1, gamma: 0.05, none: 0.05 }, 0.8, null, 100, 100],
      B: [{ alpha: 0.8, beta: 0.1, gamma: 0.1 }, 0.8, 0.9, 110, 110],
    },
    E02: {
      A: [{ none: 0.7, alpha: 0.2, beta: 0.05, gamma: 0.05 }, 0.8, null, 200, 200],
      B: [{ alpha: 0.6, beta: 0.3, gamma: 0.1 }, 0.8, 0.1, 220, 220],
    },
    E03: {
      A: [{ beta: 0.6, gamma: 0.3, alpha: 0.05, none: 0.05 }, 0.8, null, 300, 300],
      B: [{ beta: 0.7, gamma: 0.2, alpha: 0.1 }, 0.8, 0.8, 330, 330],
    },
    E04: {
      A: [{ alpha: 0.5, none: 0.3, beta: 0.1, gamma: 0.1 }, 0.8, null, 400, 400],
      B: [{ alpha: 0.55, beta: 0.35, gamma: 0.1 }, 0.8, 0.05, 440, 440],
    },
  };
  for (const [promptId, byArm] of Object.entries(armsRaw)) {
    for (const [arm, [probs, confidence, scope, latency, tokens]] of Object.entries(byArm)) {
      const answers = { skill: choice(probs, confidence) };
      if (arm === "B") answers.scope = scope;
      add(
        (s) => s.phase === "arms" && s.promptId === promptId && s.arm === arm,
        `arms ${promptId} ${arm}`,
        answers,
        { latency, tokens },
      );
    }
  }

  // --- rotation Arm A ---
  const rotA = {
    E01: [
      [{ alpha: 0.6, beta: 0.3, gamma: 0.05, none: 0.05 }, 0.6],
      [{ beta: 0.6, alpha: 0.3, gamma: 0.05, none: 0.05 }, 0.6],
      [{ alpha: 0.6, beta: 0.3, gamma: 0.05, none: 0.05 }, 0.6],
      [{ alpha: 0.6, beta: 0.3, gamma: 0.05, none: 0.05 }, 0.6],
    ],
    E02: [
      [{ none: 0.6, alpha: 0.3, beta: 0.05, gamma: 0.05 }, 0.6],
      [{ alpha: 0.6, none: 0.3, beta: 0.05, gamma: 0.05 }, 0.6],
      [{ none: 0.6, alpha: 0.3, beta: 0.05, gamma: 0.05 }, 0.6],
      [{ none: 0.6, alpha: 0.3, beta: 0.05, gamma: 0.05 }, 0.6],
    ],
    E03: Array.from({ length: 4 }, () => [{ beta: 0.7, alpha: 0.2, gamma: 0.05, none: 0.05 }, 0.7]),
    E04: Array.from({ length: 4 }, () => [{ none: 0.7, alpha: 0.2, beta: 0.05, gamma: 0.05 }, 0.7]),
  };
  for (const [promptId, rotations] of Object.entries(rotA)) {
    const spec = findSpec(
      specs,
      (s) => s.phase === "rotation" && s.promptId === promptId && s.arm === "A",
      `rotation A ${promptId}`,
    );
    const answers = {};
    rotations.forEach(([labelMap, confidence], r) => {
      answers[`r${String(r).padStart(2, "0")}`] = choice(
        rotationProbsFromLabelMap(labelMap, spec.meta.label_order, r),
        confidence,
      );
    });
    responses.push(lineFromSpec(spec, answers));
  }

  // --- rotation Arm B ---
  const rotB = {
    E01: {
      scope: 0.9,
      rotations: [
        [{ alpha: 0.6, beta: 0.3, gamma: 0.1 }, 0.9],
        [{ beta: 0.6, alpha: 0.3, gamma: 0.1 }, 0.9],
        [{ alpha: 0.6, beta: 0.3, gamma: 0.1 }, 0.9],
      ],
    },
    E02: {
      scope: 0.1,
      rotations: Array.from({ length: 3 }, () => [{ alpha: 0.6, beta: 0.3, gamma: 0.1 }, 0.95]),
    },
    E03: {
      scope: 0.8,
      rotations: Array.from({ length: 3 }, () => [{ beta: 0.7, gamma: 0.2, alpha: 0.1 }, 0.95]),
    },
    E04: {
      scope: 0.05,
      rotations: Array.from({ length: 3 }, () => [{ alpha: 0.6, beta: 0.3, gamma: 0.1 }, 0.95]),
    },
  };
  for (const [promptId, entry] of Object.entries(rotB)) {
    const spec = findSpec(
      specs,
      (s) => s.phase === "rotation" && s.promptId === promptId && s.arm === "B",
      `rotation B ${promptId}`,
    );
    const answers = { scope: entry.scope };
    entry.rotations.forEach(([labelMap, confidence], r) => {
      answers[`r${String(r).padStart(2, "0")}`] = choice(
        rotationProbsFromLabelMap(labelMap, spec.meta.label_order, r),
        confidence,
      );
    });
    responses.push(lineFromSpec(spec, answers));
  }

  return { responses, specs };
}

function analyzeSynthetic() {
  const { responses } = buildSynthetic();
  return analyzeRun({
    responses,
    baseline,
    expanded,
    skills,
    model: DEFAULT_MODEL,
    referenceModel: BASELINE_REFERENCE_MODEL,
  });
}

// --- baseline ---------------------------------------------------------------

test("analyzeRun baseline reports per-model metrics and per-prompt delta", () => {
  const summary = analyzeSynthetic();

  const reference = summary.baseline.perModel[BASELINE_REFERENCE_MODEL];
  assert.equal(reference.count, 3);
  approx(reference.top1Accuracy, 1);
  approx(reference.postGateAcceptedRate, 1);
  approx(reference.postGateTop1Rate, 1);
  approx(reference.abstentionRate, 1 / 3);

  const candidate = summary.baseline.perModel[DEFAULT_MODEL];
  assert.equal(candidate.count, 3);
  approx(candidate.top1Accuracy, 2 / 3);
  approx(candidate.postGateAcceptedRate, 1);
  approx(candidate.postGateTop1Rate, 2 / 3);
  approx(candidate.abstentionRate, 1 / 3);

  const b01 = summary.baseline.perPrompt.find((p) => p.promptId === "B01");
  assert.ok(b01);
  assert.equal(b01.expected, "alpha");
  assert.equal(b01.reference.top, "alpha");
  assert.equal(b01.candidate.top, "alpha");
  approx(b01.reference.confidence, 0.8);
  approx(b01.candidate.confidence, 0.6);
  approx(b01.max_abs_diff, 0.2);
  assert.equal(b01.max_diff_label, "alpha");

  const b02 = summary.baseline.perPrompt.find((p) => p.promptId === "B02");
  assert.equal(b02.reference.top, "beta");
  assert.equal(b02.candidate.top, "alpha");
  approx(b02.max_abs_diff, 0.1);
  assert.equal(b02.max_diff_label, "alpha");

  const b03 = summary.baseline.perPrompt.find((p) => p.promptId === "B03");
  approx(b03.max_abs_diff, 0.2);
  assert.equal(b03.max_diff_label, "none");
});

// --- determinism ------------------------------------------------------------

test("analyzeRun determinism reports bit-identical rates and top-1 flips", () => {
  const summary = analyzeSynthetic();

  const repeat = summary.determinism.repeat;
  assert.equal(repeat.count, 3);
  approx(repeat.bitIdenticalRate, 1 / 3);
  approx(repeat.meanAbsDiff, (0 + 0.025 + 0.15) / 3);
  approx(repeat.maxAbsDiff, 0.3);
  approx(repeat.top1FlipRate, 1 / 3);

  const reverse = summary.determinism.reverse;
  assert.equal(reverse.count, 3);
  approx(reverse.bitIdenticalRate, 1 / 3);
  approx(reverse.meanAbsDiff, (0.05 + 0 + 0.025) / 3);
  approx(reverse.maxAbsDiff, 0.1);
  approx(reverse.top1FlipRate, 0);

  const b03 = summary.determinism.perPrompt.find((p) => p.promptId === "B03");
  assert.equal(b03.original.top, "none");
  assert.equal(b03.repeat.top, "alpha");
  assert.equal(b03.reverse.top, "none");
});

// --- keychannel -------------------------------------------------------------

test("analyzeRun keychannel reports change rates and delta metrics", () => {
  const summary = analyzeSynthetic();
  const pairs = summary.keychannel.pairs;

  assert.equal(pairs.realVsAliasId.count, 4);
  approx(pairs.realVsAliasId.top1ChangeRate, 0.25);
  approx(pairs.realVsAliasId.meanAbsDiff, 0.05);
  approx(pairs.realVsAliasId.maxAbsDiff, 0.4);
  approx(pairs.realVsAliasId.bitIdenticalRate, 0.75);

  assert.equal(pairs.aliasIdVsAliasDesc.count, 4);
  approx(pairs.aliasIdVsAliasDesc.top1ChangeRate, 0);
  approx(pairs.aliasIdVsAliasDesc.meanAbsDiff, 0);
  approx(pairs.aliasIdVsAliasDesc.maxAbsDiff, 0);
  approx(pairs.aliasIdVsAliasDesc.bitIdenticalRate, 1);

  approx(pairs.realVsAliasDesc.top1ChangeRate, 0.25);
  approx(pairs.realVsAliasDesc.maxAbsDiff, 0.4);

  const e01 = summary.keychannel.perPrompt.find((p) => p.promptId === "E01");
  assert.equal(e01.realTop, "alpha");
  assert.equal(e01.aliasIdTop, "beta");
  assert.equal(e01.aliasDescTop, "beta");
});

// --- rotation ---------------------------------------------------------------

test("analyzeRun rotation Arm A reports flips, deltaP and confidence groups", () => {
  const summary = analyzeSynthetic();
  const a = summary.rotation.A;

  assert.equal(a.promptCount, 4);
  approx(a.anyFlipRate, 0.5);
  approx(a.pairwiseFlipRate, 0.25);
  assert.equal(a.flipTypes.skill_skill, 3);
  assert.equal(a.flipTypes.skill_none, 3);
  approx(a.postGatePairwiseFlipRate, 0.25);
  approx(a.postGateAnyFlipRate, 0.5);

  approx(a.deltaP.top1Skill.mean, 0.9 / 16);
  approx(a.deltaP.top1Skill.max, 0.225);
  approx(a.deltaP.runnerUp.mean, 0.45 / 16);
  approx(a.deltaP.runnerUp.max, 0.225);
  approx(a.deltaP.none.mean, 0.45 / 16);
  approx(a.deltaP.none.max, 0.225);

  approx(a.confidence.flipped.mean, 0.6);
  approx(a.confidence.flipped.median, 0.6);
  approx(a.confidence.flipped.min, 0.6);
  approx(a.confidence.stable.mean, 0.7);
  approx(a.margin.flipped.mean, 0.3);
  approx(a.margin.stable.mean, 0.5);
});

test("analyzeRun rotation Arm B uses dev noul cutoff and scope-out none delta", () => {
  const summary = analyzeSynthetic();
  const b = summary.rotation.B;

  assert.equal(b.promptCount, 4);
  approx(b.anyFlipRate, 0.25);
  approx(b.pairwiseFlipRate, 2 / 12);
  assert.equal(b.flipTypes.skill_skill, 2);
  assert.equal(b.flipTypes.skill_none, 0);
  approx(b.postGatePairwiseFlipRate, 2 / 12);
  approx(b.postGateAnyFlipRate, 0.25);

  // E01 alpha/beta probabilities are 0.6/0.3, 0.3/0.6, 0.6/0.3 across the
  // three rotations (mean 0.5/0.4), giving deltas 0.1, 0.2, 0.1 per prompt.
  approx(b.deltaP.top1Skill.mean, 0.4 / 12);
  approx(b.deltaP.top1Skill.max, 0.2);
  approx(b.deltaP.runnerUp.mean, 0.4 / 12);
  approx(b.deltaP.runnerUp.max, 0.2);
  // Rotation-reference none delta for Arm B: scope-out is constant across
  // rotations, so the delta against its own rotation mean is zero.
  approx(b.deltaP.none.mean, 0);
  approx(b.deltaP.none.max, 0);
  // Separate scope-out gap against the Arm A rotation-mean none probability.
  approx(b.noneScopeOutGapVsArmA.mean, (0.05 + 0.375 + 0.15 + 0.25) / 4);
  approx(b.noneScopeOutGapVsArmA.max, 0.375);
  assert.equal(b.noneScopeOutGapVsArmA.count, 4);

  approx(b.confidence.flipped.mean, 0.9);
  approx(b.confidence.stable.mean, 0.95);
});

// --- arms -------------------------------------------------------------------

test("analyzeRun arms reports abstention, latency/token and held-out metrics", () => {
  const summary = analyzeSynthetic();

  const aDefault = summary.arms.A.default.all;
  assert.equal(aDefault.count, 4);
  approx(aDefault.top1Accuracy, 0.75);
  approx(aDefault.postGateAcceptedRate, 0.75);
  approx(aDefault.abstentionRate, 0.25);
  approx(aDefault.precision, 1);
  approx(aDefault.recall, 0.5);
  approx(aDefault.f1, 2 / 3);
  approx(summary.arms.A.default.dev.precision, 1);
  approx(summary.arms.A.default.dev.recall, 1);
  approx(summary.arms.A.default.test.precision, 0);
  approx(summary.arms.A.default.test.recall, 0);

  const bDefault = summary.arms.B.default.all;
  assert.equal(bDefault.count, 4);
  approx(bDefault.postGateAcceptedRate, 0.5);
  approx(bDefault.abstentionRate, 0);
  approx(bDefault.precision, 0);
  approx(bDefault.recall, 0);

  // Dev sweep picks the perfect dev config: highest minConfidence, then
  // lowest noul cutoff above the dev none prompt's noul (0.1).
  assert.equal(summary.thresholdAudit.best.B.noulCutoff, 0.15);
  assert.equal(summary.thresholdAudit.best.B.minConfidence, 0.8);

  const bHeldOutBest = summary.thresholdAudit.heldOutTest.B.best;
  approx(bHeldOutBest.balancedAccuracy, 1);
  approx(bHeldOutBest.precision, 1);
  approx(bHeldOutBest.recall, 1);
  approx(summary.thresholdAudit.heldOutTest.B.default.balancedAccuracy, 0.5);
  approx(summary.thresholdAudit.heldOutTest.A.default.balancedAccuracy, 0.5);
  approx(summary.thresholdAudit.heldOutTest.A.best.balancedAccuracy, 0.5);

  // Latency / tokens: A [100,200,300,400], B [110,220,330,440].
  approx(summary.arms.A.latency.mean, 250);
  approx(summary.arms.A.latency.median, 250);
  approx(summary.arms.A.latency.p95, 385);
  approx(summary.arms.B.latency.mean, 275);
  approx(summary.arms.B.latency.median, 275);
  approx(summary.arms.B.latency.p95, 423.5);
  approx(summary.arms.A.tokens.mean, 250);
  approx(summary.arms.comparison.latencyMeanDeltaBA, 25);
  approx(summary.arms.comparison.latencyP95DeltaBA, 38.5);
  approx(summary.arms.comparison.tokenMeanDeltaBA, 25);

  // None mass: A none probs, B scope-out (1 - noul).
  approx(summary.arms.A.noneMass.mean, (0.05 + 0.7 + 0.05 + 0.3) / 4);
  approx(summary.arms.A.noneMass.p95, 0.64);
  approx(summary.arms.B.noneMass.mean, (0.1 + 0.9 + 0.2 + 0.95) / 4);
});

// --- sweepConfigs dev-only leak ---------------------------------------------

test("sweepConfigs tunes on dev only; test records cannot change the dev choice", () => {
  const leakPrompts = [
    { id: "D-SKILL", prompt: "dev skill", expected: "alpha", split: "dev", category: "clear" },
    { id: "D-NONE", prompt: "dev none", expected: "none", split: "dev", category: "none" },
    { id: "T-SKILL-1", prompt: "test skill 1", expected: "alpha", split: "test", category: "clear" },
    { id: "T-SKILL-2", prompt: "test skill 2", expected: "alpha", split: "test", category: "clear" },
    { id: "T-NONE-1", prompt: "test none 1", expected: "none", split: "test", category: "none" },
    { id: "T-NONE-2", prompt: "test none 2", expected: "none", split: "test", category: "none" },
  ];
  const scopeByPrompt = {
    "D-SKILL": 0.6,
    "D-NONE": 0.4,
    "T-SKILL-1": 0.92,
    "T-SKILL-2": 0.92,
    "T-NONE-1": 0.87,
    "T-NONE-2": 0.87,
  };

  const specs = buildRequests({
    phases: ["arms"],
    baseline: [],
    expanded: leakPrompts,
    skills,
    model: DEFAULT_MODEL,
    baselineReferenceModel: BASELINE_REFERENCE_MODEL,
  });
  const makeResponses = (scopes) =>
    specs
      .filter((s) => s.arm === "B")
      .map((spec) =>
        lineFromSpec(spec, {
          skill: choice({ alpha: 0.9, beta: 0.1 }, 0.9),
          scope: scopes[spec.promptId],
        }),
      );

  const responses = makeResponses(scopeByPrompt);
  const dev = sweepConfigs({ responses, prompts: leakPrompts, skills, split: "dev" });

  assert.ok(dev.armB.length > 1);
  // Every scored config saw only the two dev prompts.
  for (const cfg of dev.armB) assert.equal(cfg.count, 2);
  // Dev-perfect cutoffs are 0.45..0.6; tie-break picks the lowest, 0.45.
  assert.equal(dev.armB[0].noulCutoff, 0.45);
  assert.equal(dev.armB[0].minConfidence, 0.8);
  approx(dev.armB[0].balancedAccuracy, 1);

  // Sensitivity check: if the test prompts were (incorrectly) labelled dev,
  // the pooled best cutoff would be 0.9, so the dev-only result above is
  // genuinely excluding test influence.
  const pooledPrompts = leakPrompts.map((p) => ({ ...p, split: "dev" }));
  const pooled = sweepConfigs({ responses, prompts: pooledPrompts, skills, split: "dev" });
  assert.equal(pooled.armB[0].noulCutoff, 0.9);

  // Mutating or removing test-split records must not change the dev result.
  const mutated = makeResponses({
    ...scopeByPrompt,
    "T-SKILL-1": 0.01,
    "T-SKILL-2": 0.01,
    "T-NONE-1": 0.99,
    "T-NONE-2": 0.99,
  });
  assert.deepEqual(
    sweepConfigs({ responses: mutated, prompts: leakPrompts, skills, split: "dev" }).armB[0],
    dev.armB[0],
  );
  const devOnlyResponses = responses.filter((l) => l.prompt_id.startsWith("D-"));
  assert.deepEqual(
    sweepConfigs({ responses: devOnlyResponses, prompts: leakPrompts, skills, split: "dev" }).armB,
    dev.armB,
  );
});

// --- sweep tie-break order --------------------------------------------------

test("sweepConfigs tie-breaks by higher minConfidence before plain accuracy", () => {
  // 3 skill prompts + 1 none prompt, all with confidence 0.5. Low
  // minConfidence (<= 0.5) invokes: all skills correct, none prompt wrong
  // (balanced 0.5, accuracy 0.75). High minConfidence (>= 0.6) abstains:
  // all skills wrong, none prompt correct (balanced 0.5, accuracy 0.25).
  // Balanced accuracy ties, so the mandated tie-break (higher
  // minConfidence first) must win over plain accuracy.
  const tiePrompts = [
    { id: "TS1", prompt: "tie skill 1", expected: "alpha", split: "dev", category: "clear" },
    { id: "TS2", prompt: "tie skill 2", expected: "alpha", split: "dev", category: "clear" },
    { id: "TS3", prompt: "tie skill 3", expected: "alpha", split: "dev", category: "clear" },
    { id: "TN1", prompt: "tie none", expected: "none", split: "dev", category: "none" },
  ];
  const specs = buildRequests({
    phases: ["arms"],
    baseline: [],
    expanded: tiePrompts,
    skills,
    model: DEFAULT_MODEL,
    baselineReferenceModel: BASELINE_REFERENCE_MODEL,
  });
  const responses = specs.map((spec) => {
    if (spec.arm === "A") {
      return lineFromSpec(spec, {
        skill: choice({ alpha: 0.9, beta: 0.05, gamma: 0.0, none: 0.05 }, 0.5),
      });
    }
    return lineFromSpec(spec, {
      skill: choice({ alpha: 0.9, beta: 0.05, gamma: 0.05 }, 0.5),
      scope: 0.95,
    });
  });

  const { armA, armB } = sweepConfigs({
    responses,
    prompts: tiePrompts,
    skills,
    split: "dev",
  });

  const lowA = armA.find(
    (c) => c.minConfidence === 0.5 && c.margin === 0.05,
  );
  assert.ok(lowA, "expected a low-minConfidence Arm A config");
  approx(lowA.balancedAccuracy, 0.5);
  approx(lowA.accuracy, 0.75);

  assert.equal(armA[0].minConfidence, 0.8);
  approx(armA[0].balancedAccuracy, 0.5);
  approx(armA[0].accuracy, 0.25);

  assert.equal(armB[0].minConfidence, 0.8);
  assert.equal(armB[0].noulCutoff, 0.05);
  approx(armB[0].balancedAccuracy, 0.5);
  approx(armB[0].accuracy, 0.25);
  const lowBIndex = armB.findIndex(
    (c) => c.minConfidence === 0.5 && c.noulCutoff === 0.05,
  );
  assert.ok(lowBIndex > 0, "higher-accuracy low-minConfidence config must not win");
});

// --- malformed input robustness ---------------------------------------------

test("analyzeRun and renderReport survive malformed and empty responses", () => {
  const summary = analyzeRun({
    responses: [
      { phase: "baseline", model: DEFAULT_MODEL, prompt_id: "B01", expected: "alpha", ok: false, answers: null },
      { phase: "baseline", model: DEFAULT_MODEL, prompt_id: "B01", expected: "alpha", ok: true, answers: { skill: { confidence: 0.9 } } },
      { phase: "arms", arm: "B", prompt_id: "E01", expected: "alpha", split: "dev", ok: true, answers: { skill: null, scope: "high" } },
      { phase: "rotation", arm: "B", prompt_id: "E01", expected: "alpha", split: "dev", ok: true, meta: { label_order: ["alpha", "beta", "gamma"] }, answers: null },
      null,
      "junk",
    ],
    baseline,
    expanded,
    skills,
    model: DEFAULT_MODEL,
    referenceModel: BASELINE_REFERENCE_MODEL,
  });
  assert.ok(summary.baseline);
  assert.ok(summary.arms);
  assert.ok(summary.rotation);
  const report = renderReport(summary);
  assert.ok(report.includes("n/a"));
  assert.ok(report.includes(FINAL_SENTENCE));

  const empty = analyzeRun({ responses: [], baseline: [], expanded: [], skills: [] });
  assert.ok(renderReport(empty).includes("## 1. Baseline Replay"));
});

// --- report renderer --------------------------------------------------------

test("renderReport contains required sections, phrases and final sentence", () => {
  const summary = analyzeSynthetic();
  const report = renderReport(summary);

  for (const heading of [
    "## 1. Baseline Replay",
    "## 2. Determinism",
    "## 3. Key-Channel Probe",
    "## 4. Position Probe",
    "## 5. Arm A vs Arm B",
    "## 6. Expanded Dataset & Threshold Audit",
    "## 7. Follow-Up Decision Rules",
  ]) {
    assert.ok(report.includes(heading), `missing heading ${heading}`);
  }
  for (const phrase of [
    "human review",
    "does not change production code",
    "noul cutoff",
    "skill A ↔ skill B",
    "skill ↔ none",
    "Sampled rotations, not the full 37/36-rotation cycle",
  ]) {
    assert.ok(report.includes(phrase), `missing phrase ${phrase}`);
  }
  assert.ok(report.trimEnd().endsWith(FINAL_SENTENCE));
  // Numbers are formatted to three decimals.
  assert.ok(report.includes("0.667"));
  assert.ok(report.includes("0.333"));
});

test("renderReport never prints values stored under unknown SECRET_KEY fields", () => {
  const summary = analyzeSynthetic();
  const polluted = structuredClone(summary);
  polluted.SECRET_KEY = SECRET_KEY;
  polluted.baseline.SECRET_KEY = SECRET_KEY;
  polluted.arms.A.SECRET_KEY = SECRET_KEY;
  polluted.rotation.B.SECRET_KEY = SECRET_KEY;
  polluted.thresholdAudit.SECRET_KEY = SECRET_KEY;
  const report = renderReport(polluted);
  assert.ok(!report.includes(SECRET_KEY));
});

test("renderReport handles an empty summary object", () => {
  const report = renderReport({});
  assert.ok(report.includes("## 1. Baseline Replay"));
  assert.ok(report.includes("n/a"));
  assert.ok(report.trimEnd().endsWith(FINAL_SENTENCE));
  assert.ok(!report.includes(SECRET_KEY));
});

// --- writeAnalysis and CLI ----------------------------------------------------

async function writeSyntheticFiles(dir) {
  const { responses } = buildSynthetic();
  const dataDir = join(dir, "data");
  await mkdir(dataDir, { recursive: true });
  await writeFile(join(dataDir, "skills.json"), JSON.stringify(skills, null, 2), "utf8");
  await writeFile(join(dataDir, "baseline.json"), JSON.stringify(baseline, null, 2), "utf8");
  await writeFile(join(dataDir, "expanded.json"), JSON.stringify(expanded, null, 2), "utf8");
  const responsesPath = join(dir, "responses.jsonl");
  await writeFile(
    responsesPath,
    `${responses.map((l) => JSON.stringify(l)).join("\n")}\n\n`,
    "utf8",
  );
  return { dataDir, responsesPath };
}

test("writeAnalysis writes summary.json and report.md in a temp dir", async () => {
  const dir = await mkdtemp(join(tmpdir(), "skill-router-analyze-"));
  try {
    const { dataDir, responsesPath } = await writeSyntheticFiles(dir);
    const outDir = join(dir, "out");
    const { summary, report } = await writeAnalysis({
      responsesPath,
      baselinePath: join(dataDir, "baseline.json"),
      expandedPath: join(dataDir, "expanded.json"),
      skillsPath: join(dataDir, "skills.json"),
      outDir,
    });
    assert.equal(summary.model, DEFAULT_MODEL);
    assert.ok(report.includes("## 1. Baseline Replay"));

    const summaryText = await readFile(join(outDir, "summary.json"), "utf8");
    const parsed = JSON.parse(summaryText);
    assert.equal(parsed.model, DEFAULT_MODEL);
    assert.ok(parsed.baseline.perPrompt.length >= 1);
    assert.ok(!summaryText.includes(SECRET_KEY));

    const reportText = await readFile(join(outDir, "report.md"), "utf8");
    assert.equal(reportText, report);
    assert.ok(reportText.trimEnd().endsWith(FINAL_SENTENCE));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("analyze.mjs CLI writes custom and sibling outputs without key material", async () => {
  const dir = await mkdtemp(join(tmpdir(), "skill-router-analyze-cli-"));
  try {
    const { dataDir, responsesPath } = await writeSyntheticFiles(dir);
    const customReport = join(dir, "custom", "my-report.md");
    const customSummary = join(dir, "custom", "my-summary.json");
    const child = spawnSync(
      process.execPath,
      [
        "evals/analyze.mjs",
        responsesPath,
        "--data-dir",
        dataDir,
        "--out",
        customReport,
        "--summary",
        customSummary,
      ],
      { cwd: REPO_ROOT, encoding: "utf8", timeout: 20000 },
    );
    assert.equal(child.status, 0, `CLI failed: status=${child.status} stderr=${child.stderr}`);
    const combined = `${child.stdout}\n${child.stderr}`;
    assert.ok(!combined.includes(SECRET_KEY));
    const reportText = await readFile(customReport, "utf8");
    assert.ok(reportText.includes("## 5. Arm A vs Arm B"));
    const parsed = JSON.parse(await readFile(customSummary, "utf8"));
    assert.equal(parsed.model, DEFAULT_MODEL);

    // Default sibling paths next to the responses file.
    const sibling = spawnSync(
      process.execPath,
      ["evals/analyze.mjs", responsesPath, "--data-dir", dataDir],
      { cwd: REPO_ROOT, encoding: "utf8", timeout: 20000 },
    );
    assert.equal(sibling.status, 0, `CLI sibling failed: ${sibling.stderr}`);
    assert.ok((await readFile(join(dir, "report.md"), "utf8")).includes("## 2. Determinism"));
    assert.ok(JSON.parse(await readFile(join(dir, "summary.json"), "utf8")).arms);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("writeAnalysis and analyze.mjs CLI thread non-default model names", async () => {
  const dir = await mkdtemp(join(tmpdir(), "skill-router-analyze-future-model-"));
  try {
    const { responses } = buildSynthetic();
    const futureModel = "future-model-9";
    const futureReferenceModel = "future-model-8";
    const renamed = responses.map((line) => {
      if (line.model === DEFAULT_MODEL) return { ...line, model: futureModel };
      if (line.model === BASELINE_REFERENCE_MODEL) {
        return { ...line, model: futureReferenceModel };
      }
      return line;
    });
    const dataDir = join(dir, "data");
    await mkdir(dataDir, { recursive: true });
    await writeFile(join(dataDir, "skills.json"), JSON.stringify(skills, null, 2), "utf8");
    await writeFile(join(dataDir, "baseline.json"), JSON.stringify(baseline, null, 2), "utf8");
    await writeFile(join(dataDir, "expanded.json"), JSON.stringify(expanded, null, 2), "utf8");
    const responsesPath = join(dir, "responses.jsonl");
    await writeFile(
      responsesPath,
      `${renamed.map((l) => JSON.stringify(l)).join("\n")}\n`,
      "utf8",
    );

    const outDir = join(dir, "out");
    const { summary, report } = await writeAnalysis({
      responsesPath,
      baselinePath: join(dataDir, "baseline.json"),
      expandedPath: join(dataDir, "expanded.json"),
      skillsPath: join(dataDir, "skills.json"),
      outDir,
      model: futureModel,
      referenceModel: futureReferenceModel,
    });
    assert.equal(summary.model, futureModel);
    assert.equal(summary.referenceModel, futureReferenceModel);
    assert.ok(report.includes(`Candidate model: \`${futureModel}\``));
    assert.ok(report.includes(`Reference model: \`${futureReferenceModel}\``));
    const b01 = summary.baseline.perPrompt.find((p) => p.promptId === "B01");
    assert.ok(b01);
    assert.equal(b01.reference.model, futureReferenceModel);
    assert.equal(b01.candidate.model, futureModel);
    assert.equal(b01.reference.top, "alpha");
    assert.equal(b01.candidate.top, "alpha");
    approx(b01.max_abs_diff, 0.2);
    assert.ok(
      !report.includes("| B01 | alpha | n/a | n/a | n/a | n/a |"),
      "baseline row must not be n/a on both sides",
    );

    const cliSummaryPath = join(dir, "cli-summary.json");
    const cliReportPath = join(dir, "cli-report.md");
    const child = spawnSync(
      process.execPath,
      [
        "evals/analyze.mjs",
        responsesPath,
        "--data-dir",
        dataDir,
        "--out",
        cliReportPath,
        "--summary",
        cliSummaryPath,
        "--model",
        futureModel,
        "--reference-model",
        futureReferenceModel,
      ],
      { cwd: REPO_ROOT, encoding: "utf8", timeout: 20000 },
    );
    assert.equal(child.status, 0, `CLI failed: status=${child.status} stderr=${child.stderr}`);
    const cliSummary = JSON.parse(await readFile(cliSummaryPath, "utf8"));
    assert.equal(cliSummary.model, futureModel);
    assert.equal(cliSummary.referenceModel, futureReferenceModel);
    const cliB01 = cliSummary.baseline.perPrompt.find((p) => p.promptId === "B01");
    approx(cliB01.max_abs_diff, 0.2);
    const cliReport = await readFile(cliReportPath, "utf8");
    assert.ok(cliReport.includes(`Candidate model: \`${futureModel}\``));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
