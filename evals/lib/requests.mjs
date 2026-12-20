// Request builders for the five Decision 2 evaluation phases.

import {
  BASELINE_REFERENCE_MODEL,
  DEFAULT_MODEL,
  ROUTER_INSTRUCTIONS,
} from "./config.mjs";
import {
  aliasKeys,
  buildRealCriteria,
  buildScopeQuestion,
  buildSkillsOnlyCriteria,
  keyChannelVariants,
  reverseCriteria,
  rotationCriteria,
  sortedKeys,
  sortedLabelEntries,
} from "./criteria.mjs";

export const PHASES = ["baseline", "determinism", "keychannel", "arms", "rotation"];

const INPUT_MAX_CHARS = 2000;
const INPUT_HEAD_CHARS = 1500;
const INPUT_TAIL_CHARS = 500;

function prepareInput(prompt) {
  const text = String(prompt ?? "").trim();
  if (text.length <= INPUT_MAX_CHARS) return text;
  return `${text.slice(0, INPUT_HEAD_CHARS)}\n[...truncated...]\n${text.slice(-INPUT_TAIL_CHARS)}`;
}

function choiceQuestion(criteria) {
  return {
    type: "choice",
    instructions: ROUTER_INSTRUCTIONS,
    criteria,
  };
}

function makeSpec({
  id,
  phase,
  model,
  promptId,
  split = null,
  category = null,
  expected = null,
  arm = null,
  variant = null,
  input,
  questions,
  meta = {},
}) {
  return {
    id,
    phase,
    model,
    promptId,
    split: split ?? null,
    category: category ?? null,
    expected: expected ?? null,
    arm: arm ?? null,
    variant: variant ?? null,
    input,
    questions,
    meta,
  };
}

function buildBaseline({ baselineEntries, model, baselineReferenceModel, skills }) {
  const specs = [];
  const models = [baselineReferenceModel, model];
  for (const entry of baselineEntries) {
    const input = prepareInput(entry.prompt);
    for (const replayModel of models) {
      specs.push(
        makeSpec({
          id: `baseline:${replayModel}:${entry.id}`,
          phase: "baseline",
          model: replayModel,
          promptId: entry.id,
          expected: entry.expected,
          input,
          questions: { skill: choiceQuestion(buildRealCriteria(skills)) },
        }),
      );
    }
  }
  return specs;
}

function buildDeterminism({ baselineEntries, model, skills }) {
  const specs = [];
  const variants = ["original", "repeat", "reverse"];
  for (const entry of baselineEntries) {
    const input = prepareInput(entry.prompt);
    for (const variant of variants) {
      const base = buildRealCriteria(skills);
      const criteria = variant === "reverse" ? reverseCriteria(base) : base;
      specs.push(
        makeSpec({
          id: `determinism:${model}:${entry.id}:${variant}`,
          phase: "determinism",
          model,
          promptId: entry.id,
          expected: entry.expected,
          variant,
          input,
          questions: { skill: choiceQuestion(criteria) },
        }),
      );
    }
  }
  return specs;
}

function buildKeychannel({ expandedEntries, model, skills }) {
  const specs = [];
  const variants = keyChannelVariants(skills);
  const labelOrder = sortedKeys(variants.real);
  const keys = aliasKeys(labelOrder.length);
  for (const entry of expandedEntries) {
    const input = prepareInput(entry.prompt);
    specs.push(
      makeSpec({
        id: `keychannel:${model}:${entry.id}`,
        phase: "keychannel",
        model,
        promptId: entry.id,
        split: entry.split,
        category: entry.category,
        expected: entry.expected,
        input,
        questions: {
          real: choiceQuestion(variants.real),
          alias_id: choiceQuestion(variants.alias_id),
          alias_desc: choiceQuestion(variants.alias_desc),
        },
        meta: {
          label_order: [...labelOrder],
          alias_keys: [...keys],
        },
      }),
    );
  }
  return specs;
}

function buildArms({ expandedEntries, model, skills }) {
  const specs = [];
  for (const entry of expandedEntries) {
    const input = prepareInput(entry.prompt);
    specs.push(
      makeSpec({
        id: `arms:${model}:${entry.id}:A`,
        phase: "arms",
        model,
        promptId: entry.id,
        split: entry.split,
        category: entry.category,
        expected: entry.expected,
        arm: "A",
        input,
        questions: { skill: choiceQuestion(buildRealCriteria(skills)) },
      }),
    );
    specs.push(
      makeSpec({
        id: `arms:${model}:${entry.id}:B`,
        phase: "arms",
        model,
        promptId: entry.id,
        split: entry.split,
        category: entry.category,
        expected: entry.expected,
        arm: "B",
        input,
        questions: {
          skill: choiceQuestion(buildSkillsOnlyCriteria(skills)),
          scope: buildScopeQuestion(skills),
        },
      }),
    );
  }
  return specs;
}

// Full cyclic rotation is 36-37 questions with the whole catalog in each.
// One such request is ~89k input tokens, above the Free Tier 50k/min limit,
// so sample a few rotations that still expose order sensitivity.
const ROTATION_SAMPLE_SIZE = 4;

export function rotationSample(size) {
  const count = Number.isInteger(size) && size > 0 ? size : 0;
  if (count <= ROTATION_SAMPLE_SIZE) {
    return Array.from({ length: count }, (_, index) => index);
  }
  const picks = [0, 1, Math.floor(count / 2), count - 1];
  return [...new Set(picks)].sort((a, b) => a - b);
}

function buildRotation({ expandedEntries, model, skills }) {
  const specs = [];
  const armAEntries = sortedLabelEntries(buildRealCriteria(skills));
  const armBEntries = sortedLabelEntries(buildSkillsOnlyCriteria(skills));

  for (const entry of expandedEntries) {
    const input = prepareInput(entry.prompt);

    for (const [arm, entries, includeNone] of [
      ["A", armAEntries, true],
      ["B", armBEntries, false],
    ]) {
      const labelOrder = entries.map((item) => item.id);
      const rotationKeys = aliasKeys(entries.length);
      const rotationIndices = rotationSample(entries.length);
      const questions = {};
      for (const rotation of rotationIndices) {
        const key = `r${String(rotation).padStart(2, "0")}`;
        questions[key] = choiceQuestion(rotationCriteria(entries, rotation));
      }
      if (arm === "B") questions.scope = buildScopeQuestion(skills);

      specs.push(
        makeSpec({
          id: `rotation:${model}:${entry.id}:${arm}`,
          phase: "rotation",
          model,
          promptId: entry.id,
          split: entry.split,
          category: entry.category,
          expected: entry.expected,
          arm,
          input,
          questions,
          meta: {
            label_order: [...labelOrder],
            rotation_keys: [...rotationKeys],
            rotation_indices: [...rotationIndices],
            include_none: includeNone,
          },
        }),
      );
    }
  }
  return specs;
}

export function buildRequests({
  phases = PHASES,
  model = DEFAULT_MODEL,
  baselineReferenceModel = BASELINE_REFERENCE_MODEL,
  baseline = [],
  expanded = [],
  skills = [],
} = {}) {
  const rawPhases =
    typeof phases === "string" ? phases.split(",").map((phase) => phase.trim()) : phases;
  const list = Array.isArray(rawPhases) ? rawPhases : PHASES;
  const requested = [];
  for (const phase of list) {
    if (!phase) continue;
    if (!PHASES.includes(phase)) throw new Error(`unknown phase: ${phase}`);
    if (!requested.includes(phase)) requested.push(phase);
  }

  const baselineEntries = Array.isArray(baseline) ? baseline : [];
  const expandedEntries = Array.isArray(expanded) ? expanded : [];
  const skillList = Array.isArray(skills) ? skills : [];

  const specs = [];
  for (const phase of requested) {
    if (phase === "baseline") {
      specs.push(
        ...buildBaseline({
          baselineEntries,
          model,
          baselineReferenceModel,
          skills: skillList,
        }),
      );
    } else if (phase === "determinism") {
      specs.push(...buildDeterminism({ baselineEntries, model, skills: skillList }));
    } else if (phase === "keychannel") {
      specs.push(...buildKeychannel({ expandedEntries, model, skills: skillList }));
    } else if (phase === "arms") {
      specs.push(...buildArms({ expandedEntries, model, skills: skillList }));
    } else if (phase === "rotation") {
      specs.push(...buildRotation({ expandedEntries, model, skills: skillList }));
    }
  }
  return specs;
}
