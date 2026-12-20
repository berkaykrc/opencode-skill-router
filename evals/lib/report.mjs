// Markdown report renderer for the Decision 2 eval summary.
//
// renderReport reads only known summary fields, so unknown fields in the
// summary object (for example a stray SECRET_KEY entry) are never printed.
// Numbers shown to three decimals; null/empty values render as `n/a`.

const FINAL_SENTENCE =
  "This evaluation does not change production code by itself. All recommendations require human review.";

function isObject(value) {
  return value !== null && typeof value === "object";
}

function fmt(value) {
  if (value === null || value === undefined || value === "") return "n/a";
  const number = Number(value);
  return Number.isFinite(number) ? number.toFixed(3) : "n/a";
}

function fmtInt(value) {
  if (value === null || value === undefined || value === "") return "n/a";
  const number = Number(value);
  return Number.isFinite(number) ? String(Math.trunc(number)) : "n/a";
}

function text(value) {
  if (value === null || value === undefined || value === "") return "n/a";
  return String(value).replaceAll("|", "\\|").replaceAll(/\s*\n\s*/g, " ");
}

function table(headers, rows) {
  const lines = [
    `| ${headers.join(" | ")} |`,
    `| ${headers.map(() => "---").join(" | ")} |`,
  ];
  if (!rows || rows.length === 0) {
    lines.push(`| ${headers.map(() => "n/a").join(" | ")} |`);
    return lines;
  }
  for (const row of rows) lines.push(`| ${row.join(" | ")} |`);
  return lines;
}

function perModelEntries(baseline) {
  const perModel = baseline?.perModel;
  if (Array.isArray(perModel)) {
    return perModel
      .filter(isObject)
      .map((metrics) => [metrics.model ?? null, metrics]);
  }
  if (isObject(perModel)) {
    return Object.entries(perModel)
      .filter(([, metrics]) => isObject(metrics))
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  }
  return [];
}

function diffOf(a, b) {
  if (typeof a !== "number" || !Number.isFinite(a)) return null;
  if (typeof b !== "number" || !Number.isFinite(b)) return null;
  return a - b;
}

export function renderReport(summary) {
  const s = isObject(summary) ? summary : {};
  const baseline = isObject(s.baseline) ? s.baseline : {};
  const determinism = isObject(s.determinism) ? s.determinism : {};
  const keychannel = isObject(s.keychannel) ? s.keychannel : {};
  const rotation = isObject(s.rotation) ? s.rotation : {};
  const arms = isObject(s.arms) ? s.arms : {};
  const audit = isObject(s.thresholdAudit) ? s.thresholdAudit : {};
  const heldOut = isObject(audit.heldOutTest) ? audit.heldOutTest : {};
  const dataset = isObject(audit.dataset)
    ? audit.dataset
    : isObject(s.dataset)
      ? s.dataset
      : {};

  const lines = [];
  lines.push("# Decision 2 Skill Routing Eval Report");
  lines.push("");
  lines.push(
    `Candidate model: \`${text(s.model)}\`. Reference model: \`${text(s.referenceModel)}\`.`,
  );
  lines.push("");

  // --- 1. Baseline Replay ---------------------------------------------------
  lines.push("## 1. Baseline Replay");
  lines.push("");
  const perModelRows = perModelEntries(baseline).map(([model, m]) => [
    text(model ?? m.model),
    fmtInt(m.count),
    fmt(m.top1Accuracy ?? m.top1ExactRate),
    fmt(m.postGateAcceptedRate ?? m.postGateAccepted),
    fmt(m.postGateTop1Rate ?? m.postGateTop1),
    fmt(m.abstentionRate),
  ]);
  lines.push(
    ...table(
      ["Model", "Count", "Top-1 exact", "Post-gate accepted", "Post-gate top-1", "Abstention rate"],
      perModelRows,
    ),
  );
  lines.push("");
  const baselineRows = (Array.isArray(baseline.perPrompt) ? baseline.perPrompt : []).map(
    (p) => [
      text(p.promptId ?? p.prompt_id),
      text(p.expected),
      text(p.reference?.top),
      fmt(p.reference?.confidence),
      text(p.candidate?.top),
      fmt(p.candidate?.confidence),
      fmt(p.max_abs_diff ?? p.maxAbsDiff),
      text(p.max_diff_label ?? p.maxDiffLabel),
    ],
  );
  lines.push(
    ...table(
      [
        "Prompt",
        "Expected",
        "Reference top",
        "Reference confidence",
        "Candidate top",
        "Candidate confidence",
        "Max \\|Δp\\|",
        "Max label",
      ],
      baselineRows,
    ),
  );
  lines.push("");

  // --- 2. Determinism --------------------------------------------------------
  lines.push("## 2. Determinism");
  lines.push("");
  const detRows = [
    ["original vs repeat", determinism.repeat],
    ["original vs reverse", determinism.reverse],
  ].map(([label, m]) => [
    label,
    fmtInt(m?.count),
    fmt(m?.bitIdenticalRate),
    fmt(m?.meanAbsDiff),
    fmt(m?.maxAbsDiff),
    fmt(m?.top1FlipRate),
  ]);
  lines.push(
    ...table(
      ["Comparison", "Count", "Bit-identical rate", "Mean \\|Δp\\|", "Max \\|Δp\\|", "Top-1 flip rate"],
      detRows,
    ),
  );
  lines.push("");
  lines.push(
    `The repeat comparison is the noise floor for later flip rates: repeat top-1 flip rate is ${fmt(determinism.repeat?.top1FlipRate)}, repeat bit-identical rate is ${fmt(determinism.repeat?.bitIdenticalRate)}, and repeat mean |Δp| is ${fmt(determinism.repeat?.meanAbsDiff)}.`,
  );
  lines.push("");

  // --- 3. Key-Channel Probe --------------------------------------------------
  lines.push("## 3. Key-Channel Probe");
  lines.push("");
  const pairs = isObject(keychannel.pairs) ? keychannel.pairs : {};
  const pairRows = [
    ["real vs alias_id", pairs.realVsAliasId],
    ["alias_id vs alias_desc", pairs.aliasIdVsAliasDesc],
    ["real vs alias_desc", pairs.realVsAliasDesc],
  ].map(([label, m]) => [
    label,
    fmtInt(m?.count),
    fmt(m?.top1ChangeRate),
    fmt(m?.meanAbsDiff),
    fmt(m?.maxAbsDiff),
    fmt(m?.bitIdenticalRate),
  ]);
  lines.push(
    ...table(
      ["Pair", "Count", "Top-1 change rate", "Mean \\|Δp\\|", "Max \\|Δp\\|", "Bit-identical rate"],
      pairRows,
    ),
  );
  lines.push("");

  // --- 4. Position Probe -----------------------------------------------------
  lines.push("## 4. Position Probe");
  lines.push("");
  // Rotation sampling deviates from the original full-cycle design; state the
  // sampled indices so flip rates are not read as full-cycle evidence.
  {
    const indicesText = (value) =>
      Array.isArray(value) && value.length > 0 ? value.join(", ") : "n/a";
    lines.push(
      `Rotations per prompt: Arm A ${fmtInt(rotation.A?.rotationsPerPrompt)} (indices ${indicesText(rotation.A?.rotationIndices)}), ` +
        `Arm B ${fmtInt(rotation.B?.rotationsPerPrompt)} (indices ${indicesText(rotation.B?.rotationIndices)}). ` +
        "Sampled rotations, not the full 37/36-rotation cycle: a full cycle repeats the whole catalog in every question (~89k input tokens per request), above the 50,000 tokens/min Free Tier limit. Flip rates below cover the sampled rotations only and understate full-cycle any-flip rates.",
    );
    lines.push("");
  }
  lines.push(
    `Repeat noise floor (original vs repeat top-1 flip rate): ${fmt(determinism.repeat?.top1FlipRate)}. ` +
      "Flip types count unordered rotation pairs whose top-1 differs: `skill A ↔ skill B` when both top-1 labels are skills, and `skill ↔ none` when exactly one top-1 label is `none`.",
  );
  lines.push("");
  const armRows = ["A", "B"].map((arm) => {
    const r = isObject(rotation[arm]) ? rotation[arm] : {};
    return [
      arm,
      fmtInt(r.promptCount),
      fmt(r.anyFlipRate),
      fmt(r.pairwiseFlipRate),
      fmt(r.postGateAnyFlipRate),
      fmt(r.postGatePairwiseFlipRate),
      fmtInt(r.flipTypes?.skill_skill),
      fmtInt(r.flipTypes?.skill_none),
    ];
  });
  lines.push(
    ...table(
      [
        "Arm",
        "Prompts",
        "Any-flip rate",
        "Pairwise flip rate",
        "Post-gate any-flip rate",
        "Post-gate pairwise flip rate",
        "skill A ↔ skill B pairs",
        "skill ↔ none pairs",
      ],
      armRows,
    ),
  );
  lines.push("");
  const deltaRows = ["A", "B"].map((arm) => {
    const d = isObject(rotation[arm]?.deltaP) ? rotation[arm].deltaP : {};
    return [
      arm,
      fmt(d.top1Skill?.mean),
      fmt(d.top1Skill?.max),
      fmt(d.runnerUp?.mean),
      fmt(d.runnerUp?.max),
      fmt(d.none?.mean),
      fmt(d.none?.max),
    ];
  });
  lines.push(
    ...table(
      [
        "Arm",
        "Δp top-1 skill mean",
        "Δp top-1 skill max",
        "Δp runner-up mean",
        "Δp runner-up max",
        "Δp none mean",
        "Δp none max",
      ],
      deltaRows,
    ),
  );
  lines.push("");
  lines.push(
    "Δp values are measured against each prompt's per-label rotation mean. For Arm A the `none` column uses the mapped `none` probability; for Arm B the `none` column uses the scope-out probability `1 - noul` separately (constant across rotations, so its rotation-reference Δp is 0.000 by construction).",
  );
  if (isObject(rotation.B?.noneScopeOutGapVsArmA)) {
    lines.push(
      `Arm B scope-out gap vs the Arm A rotation-mean none probability: mean |Δp| ${fmt(rotation.B.noneScopeOutGapVsArmA.mean)}, max |Δp| ${fmt(rotation.B.noneScopeOutGapVsArmA.max)}, count ${fmtInt(rotation.B.noneScopeOutGapVsArmA.count)}.`,
    );
  }
  lines.push("");
  const confRows = [];
  for (const arm of ["A", "B"]) {
    const r = isObject(rotation[arm]) ? rotation[arm] : {};
    for (const group of ["flipped", "stable"]) {
      confRows.push([
        arm,
        group,
        fmt(r.confidence?.[group]?.mean),
        fmt(r.confidence?.[group]?.median),
        fmt(r.confidence?.[group]?.min),
        fmt(r.margin?.[group]?.mean),
        fmt(r.margin?.[group]?.median),
        fmt(r.margin?.[group]?.min),
      ]);
    }
  }
  lines.push(
    ...table(
      [
        "Arm",
        "Prompt group",
        "Confidence mean",
        "Confidence median",
        "Confidence min",
        "Margin mean",
        "Margin median",
        "Margin min",
      ],
      confRows,
    ),
  );
  lines.push("");

  // --- 5. Arm A vs Arm B -----------------------------------------------------
  lines.push("## 5. Arm A vs Arm B");
  lines.push("");
  const bestB = isObject(audit.best?.B) ? audit.best.B : null;
  lines.push(
    `Arm B dev-selected noul cutoff is ${fmt(bestB?.noulCutoff)} (chosen on the dev split in Section 6); Arm A has no noul cutoff.`,
  );
  lines.push("");
  const armSummaryRows = ["A", "B"].map((arm) => {
    const entry = isObject(arms[arm]) ? arms[arm] : {};
    const m = isObject(entry.default?.all) ? entry.default.all : {};
    return [
      arm,
      fmtInt(m.count ?? entry.count),
      fmt(m.postGateAcceptedRate),
      fmt(m.abstentionRate),
      fmt(m.precision),
      fmt(m.recall),
      fmt(m.f1),
      fmt(entry.noneMass?.mean),
      fmt(entry.noneMass?.p95),
    ];
  });
  lines.push(
    ...table(
      [
        "Arm",
        "Count",
        "Post-gate accepted",
        "Abstention rate",
        "Abstention precision",
        "Abstention recall",
        "Abstention F1",
        "None mass mean",
        "None mass p95",
      ],
      armSummaryRows,
    ),
  );
  lines.push("");
  lines.push(
    "None mass for Arm A is the `none` probability; for Arm B it is the scope-out mass `1 - noul`. Abstention precision/recall treat abstaining as positive and expected `none` as truth-positive.",
  );
  lines.push("");
  const splitRows = [];
  for (const arm of ["A", "B"]) {
    const entry = isObject(arms[arm]) ? arms[arm] : {};
    for (const split of ["dev", "test"]) {
      const m = isObject(entry.default?.[split]) ? entry.default[split] : {};
      splitRows.push([
        arm,
        split,
        fmtInt(m.count),
        fmt(m.precision),
        fmt(m.recall),
        fmt(m.f1),
        fmtInt(m.tp),
        fmtInt(m.fp),
        fmtInt(m.fn),
        fmtInt(m.tn),
      ]);
    }
  }
  lines.push(
    ...table(
      ["Arm", "Split", "Count", "Precision", "Recall", "F1", "TP", "FP", "FN", "TN"],
      splitRows,
    ),
  );
  lines.push("");
  const latRows = ["A", "B"].map((arm) => {
    const entry = isObject(arms[arm]) ? arms[arm] : {};
    return [
      arm,
      fmt(entry.latency?.mean),
      fmt(entry.latency?.median),
      fmt(entry.latency?.p95),
      fmt(entry.tokens?.mean),
      fmt(entry.tokens?.median),
      fmt(entry.tokens?.p95),
    ];
  });
  lines.push(
    ...table(
      ["Arm", "Latency mean", "Latency median", "Latency p95", "Input tokens mean", "Input tokens median", "Input tokens p95"],
      latRows,
    ),
  );
  lines.push("");
  const comparison = isObject(arms.comparison) ? arms.comparison : {};
  const latencyDelta =
    comparison.latencyMeanDeltaBA ??
    diffOf(arms.B?.latency?.mean, arms.A?.latency?.mean);
  const latencyP95Delta =
    comparison.latencyP95DeltaBA ??
    diffOf(arms.B?.latency?.p95, arms.A?.latency?.p95);
  const latencyP95Pct =
    comparison.latencyP95DeltaPercentBA ??
    (typeof latencyP95Delta === "number" &&
    typeof arms.A?.latency?.p95 === "number" &&
    arms.A.latency.p95 !== 0
      ? latencyP95Delta / arms.A.latency.p95
      : null);
  const tokenDelta =
    comparison.tokenMeanDeltaBA ?? diffOf(arms.B?.tokens?.mean, arms.A?.tokens?.mean);
  lines.push(
    `Per-prompt arm deltas (B - A): latency mean ${fmt(latencyDelta)}, latency p95 ${fmt(latencyP95Delta)} (${fmt(latencyP95Pct)} as a fraction of Arm A p95), input tokens mean ${fmt(tokenDelta)}.`,
  );
  lines.push("");

  // --- 6. Expanded Dataset & Threshold Audit --------------------------------
  lines.push("## 6. Expanded Dataset & Threshold Audit");
  lines.push("");
  lines.push(
    ...table(
      ["Metric", "Value"],
      [
        ["Expanded prompts", fmtInt(dataset.expandedCount)],
        ["Dev prompts", fmtInt(dataset.devCount)],
        ["Test prompts", fmtInt(dataset.testCount)],
        ["Dev none prompts", fmtInt(dataset.devNoneCount)],
        ["Test none prompts", fmtInt(dataset.testNoneCount)],
        ["Baseline prompts", fmtInt(dataset.baselineCount)],
      ],
    ),
  );
  lines.push("");
  lines.push(
    "Threshold tuning used the dev split only. Held-out test records did not influence config selection; the test metrics below are evaluation only for the default config and the dev-chosen config.",
  );
  lines.push("");
  const sweep = isObject(audit.sweep) ? audit.sweep : {};
  const topConfigs = (list) => (Array.isArray(list) ? list.slice(0, 5) : []);
  const sweepARows = topConfigs(sweep.armA).map((c) => [
    `minConfidence=${fmt(c.minConfidence)}, margin=${fmt(c.margin)}`,
    fmt(c.balancedAccuracy),
    fmt(c.accuracy ?? c.postGateAcceptedRate),
    fmt(c.precision),
    fmt(c.recall),
    fmt(c.f1),
  ]);
  lines.push("Arm A dev sweep, top configs:");
  lines.push("");
  lines.push(
    ...table(
      ["Config", "Balanced accuracy", "Accuracy", "Precision", "Recall", "F1"],
      sweepARows,
    ),
  );
  lines.push("");
  const sweepBRows = topConfigs(sweep.armB).map((c) => [
    `minConfidence=${fmt(c.minConfidence)}, margin=${fmt(c.margin)}, noul cutoff=${fmt(c.noulCutoff)}`,
    fmt(c.balancedAccuracy),
    fmt(c.accuracy ?? c.postGateAcceptedRate),
    fmt(c.precision),
    fmt(c.recall),
    fmt(c.f1),
  ]);
  lines.push("Arm B dev sweep, top configs:");
  lines.push("");
  lines.push(
    ...table(
      ["Config", "Balanced accuracy", "Accuracy", "Precision", "Recall", "F1"],
      sweepBRows,
    ),
  );
  lines.push("");
  const heldRows = [];
  for (const arm of ["A", "B"]) {
    const entry = isObject(heldOut[arm]) ? heldOut[arm] : {};
    for (const [label, key] of [
      ["default", "default"],
      ["dev-best", "best"],
    ]) {
      const m = isObject(entry[key]) ? entry[key] : {};
      heldRows.push([
        arm,
        label,
        fmt(m.balancedAccuracy),
        fmt(m.postGateAcceptedRate ?? m.accuracy),
        fmt(m.precision),
        fmt(m.recall),
        fmt(m.f1),
      ]);
    }
  }
  lines.push("Held-out test metrics:");
  lines.push("");
  lines.push(
    ...table(
      ["Arm", "Config", "Balanced accuracy", "Post-gate accepted", "Precision", "Recall", "F1"],
      heldRows,
    ),
  );
  lines.push("");

  // --- 7. Follow-Up Decision Rules -------------------------------------------
  lines.push("## 7. Follow-Up Decision Rules");
  lines.push("");
  lines.push(
    "These rules are conditional recommendations for human review, not automatic changes:",
  );
  lines.push("");

  const reverseRate = determinism.reverse?.bitIdenticalRate;
  lines.push(
    `- Reverse-call rule: if the reverse bit-identical rate is 1.000, the redundant reverse call is a candidate for removal; the observed reverse bit-identical rate is ${fmt(reverseRate)}, so ${
      reverseRate === 1 ? "the condition is met" : "the condition is not met on this evidence"
    }. Any removal requires human review.`,
  );

  const positionRate = rotation.A?.pairwiseFlipRate;
  const repeatFlipRate = determinism.repeat?.top1FlipRate;
  const positionMet =
    typeof positionRate === "number" &&
    typeof repeatFlipRate === "number" &&
    positionRate > repeatFlipRate &&
    positionRate > 0.05;
  lines.push(
    `- Position rule: if the Arm A position pairwise flip rate exceeds both the repeat noise floor and 5%, outline two-stage routing for consideration; the observed Arm A pairwise flip rate is ${fmt(positionRate)} against a repeat noise floor of ${fmt(repeatFlipRate)}, so ${
      positionMet ? "the condition is met" : "the condition is not met on this evidence"
    }. Outlining two-stage routing requires human review.`,
  );

  const skillNoneA = rotation.A?.flipTypes?.skill_none;
  const skillNoneB = rotation.B?.flipTypes?.skill_none;
  const recallA = heldOut.A?.best?.recall;
  const recallB = heldOut.B?.best?.recall;
  const reducesSkillNone =
    typeof skillNoneA === "number" &&
    typeof skillNoneB === "number" &&
    skillNoneB < skillNoneA;
  const improvesRecall =
    typeof recallA === "number" && typeof recallB === "number" && recallB > recallA;
  const flatLatency =
    typeof latencyP95Pct === "number" && latencyP95Pct <= 0.1;
  const armBMet = (reducesSkillNone || improvesRecall) && flatLatency;
  lines.push(
    `- Arm B rule: if Arm B reduces \`skill ↔ none\` instability or improves out-of-scope (none-prompt abstention) recall at flat latency (p95 delta <= 10%), include the Arm B dev-selected noul cutoff (${fmt(bestB?.noulCutoff)}) and its held-out test results for consideration; observed \`skill ↔ none\` pair counts are A=${fmtInt(skillNoneA)}, B=${fmtInt(skillNoneB)}, held-out recall is A=${fmt(recallA)}, B=${fmt(recallB)}, and the p95 latency delta fraction is ${fmt(latencyP95Pct)}, so ${
      armBMet ? "the condition is met" : "the condition is not met on this evidence"
    }. Advancing Arm B requires human review.`,
  );
  lines.push("");
  lines.push(FINAL_SENTENCE);
  lines.push("");

  return `${lines.join("\n")}\n`;
}
