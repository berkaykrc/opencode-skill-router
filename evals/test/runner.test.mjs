import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  API_URL,
  BASELINE_REFERENCE_MODEL,
  DEFAULT_MODEL,
  NONE_LABEL,
  ROUTER_INSTRUCTIONS,
  SCOPE_FALSE_DESCRIPTION,
  SCOPE_INSTRUCTIONS_HEAD,
  SCOPE_TRUE_DESCRIPTION,
} from "../lib/config.mjs";
import {
  aliasKeys,
  buildRealCriteria,
  buildSkillsOnlyCriteria,
  sortedKeys,
} from "../lib/criteria.mjs";
import { callDecisions } from "../lib/api.mjs";
import { buildRequests } from "../lib/requests.mjs";
import { executeRun, estimateRequestTokens } from "../lib/runner.mjs";

const readJson = (relativePath) =>
  JSON.parse(readFileSync(new URL(relativePath, import.meta.url), "utf8"));

const skills = readJson("../data/skills.json");
const baseline = readJson("../data/baseline.json");
const expanded = readJson("../data/expanded.json");

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const SECRET_KEY = "SECRET_KEY_XYZ";

const ALL_PHASES = ["baseline", "determinism", "keychannel", "arms", "rotation"];
const PHASE_COUNTS = {
  baseline: 24,
  determinism: 36,
  keychannel: 80,
  arms: 160,
  rotation: 160,
};

function buildAll(phases = ALL_PHASES) {
  return buildRequests({
    phases,
    model: DEFAULT_MODEL,
    baselineReferenceModel: BASELINE_REFERENCE_MODEL,
    baseline,
    expanded,
    skills,
  });
}

function fakeResponse(status, body) {
  return {
    status,
    ok: status >= 200 && status < 300,
    async json() {
      return body;
    },
    async text() {
      return typeof body === "string" ? body : JSON.stringify(body);
    },
  };
}

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      out[key] = canonicalize(value[key]);
    }
    return out;
  }
  return value;
}

function sha256(value) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

const LINE_FIELDS = [
  "request_id",
  "phase",
  "model",
  "prompt_id",
  "split",
  "category",
  "expected",
  "arm",
  "variant",
  "meta",
  "ok",
  "http_status",
  "answers",
  "usage",
  "latency_ms",
  "attempts",
  "error",
  "request_sha256",
];

// --- callDecisions ---------------------------------------------------------

test("callDecisions posts model/input/questions with x-goog-api-key header", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return fakeResponse(200, {
      answers: {
        skill: { choice: "none", probabilities: { none: 0.9, a: 0.1 }, confidence: 0.9 },
      },
      usage: { total_input_tokens: 42, total_output_tokens: 3 },
    });
  };
  const questions = {
    skill: {
      type: "choice",
      instructions: ROUTER_INSTRUCTIONS,
      criteria: { a: "A", none: NONE_LABEL },
    },
  };

  const result = await callDecisions({
    apiKey: SECRET_KEY,
    model: "test-model",
    input: "hello world",
    questions,
    fetchImpl,
    sleep: async () => {},
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, API_URL);
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.headers["x-goog-api-key"], SECRET_KEY);
  assert.equal(calls[0].init.headers["Content-Type"], "application/json");
  assert.ok(calls[0].init.signal, "timeout signal must be passed");
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    model: "test-model",
    input: "hello world",
    questions,
  });

  assert.equal(result.ok, true);
  assert.equal(result.status, 200);
  assert.deepEqual(result.answers, {
    skill: { choice: "none", probabilities: { none: 0.9, a: 0.1 }, confidence: 0.9 },
  });
  assert.deepEqual(result.usage, { total_input_tokens: 42, total_output_tokens: 3 });
  assert.equal(typeof result.latencyMs, "number");
  assert.ok(Number.isFinite(result.latencyMs) && result.latencyMs >= 0);
  assert.equal(result.attempts, 1);
  assert.equal(result.error, null);
});

test("callDecisions retries 429 then 500 then succeeds with backoff", async () => {
  const responses = [
    fakeResponse(429, { error: { message: "rate limited" } }),
    fakeResponse(500, { error: { message: "server error" } }),
    fakeResponse(200, {
      answers: { skill: { choice: "a" } },
      usage: { total_input_tokens: 5 },
    }),
  ];
  let index = 0;
  const sleeps = [];
  const fetchImpl = async () => responses[index++];

  const result = await callDecisions({
    apiKey: SECRET_KEY,
    model: "test-model",
    input: "input",
    questions: {},
    fetchImpl,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });

  assert.equal(index, 3);
  assert.equal(result.ok, true);
  assert.equal(result.status, 200);
  assert.equal(result.attempts, 3);
  assert.deepEqual(result.answers, { skill: { choice: "a" } });
  assert.deepEqual(result.usage, { total_input_tokens: 5 });
  assert.deepEqual(sleeps, [250, 500]);
});

test("callDecisions runs beforeAttempt before every HTTP attempt", async () => {
  const responses = [
    fakeResponse(429, {
      error: { message: "Rate limit exceeded. Please retry in 26s." },
    }),
    fakeResponse(200, {
      answers: { skill: { choice: "none" } },
      usage: { total_input_tokens: 5 },
    }),
  ];
  let index = 0;
  const seen = [];

  const result = await callDecisions({
    apiKey: SECRET_KEY,
    model: "test-model",
    input: "input",
    questions: {},
    fetchImpl: async () => responses[index++],
    sleep: async () => {},
    beforeAttempt: async (attempt) => {
      seen.push(attempt);
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.attempts, 2);
  assert.deepEqual(seen, [1, 2]);
});

test("callDecisions waits for the server retry delay parsed from a 429 message", async () => {
  const responses = [
    fakeResponse(429, {
      error: {
        message: "Rate limit exceeded. Please retry in 26s or upgrade your tier.",
      },
    }),
    fakeResponse(200, {
      answers: { skill: { choice: "none" } },
      usage: { total_input_tokens: 5 },
    }),
  ];
  let index = 0;
  const sleeps = [];

  const result = await callDecisions({
    apiKey: SECRET_KEY,
    model: "test-model",
    input: "input",
    questions: {},
    fetchImpl: async () => responses[index++],
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });

  assert.equal(index, 2);
  assert.equal(result.ok, true);
  assert.equal(result.status, 200);
  assert.ok(result.attempts >= 2);
  assert.deepEqual(result.answers, { skill: { choice: "none" } });
  assert.equal(result.retryDelayMs, 26000);
  assert.ok(sleeps.some((ms) => ms >= 26000), `sleeps: ${JSON.stringify(sleeps)}`);
});

test("callDecisions prefers Retry-After header over the 429 message text", async () => {
  const responses = [
    {
      ...fakeResponse(429, { error: { message: "Please retry in 5s" } }),
      headers: { get: (name) => (name === "retry-after" ? "9" : null) },
    },
    fakeResponse(200, { answers: {}, usage: {} }),
  ];
  let index = 0;
  const sleeps = [];

  const result = await callDecisions({
    apiKey: SECRET_KEY,
    model: "test-model",
    input: "input",
    questions: {},
    fetchImpl: async () => responses[index++],
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });

  assert.equal(result.retryDelayMs, 9000);
  assert.ok(sleeps.some((ms) => ms >= 9000), `sleeps: ${JSON.stringify(sleeps)}`);
});

test("callDecisions returns retryDelayMs after 429 retries are exhausted", async () => {
  let calls = 0;
  const sleeps = [];

  const result = await callDecisions({
    apiKey: SECRET_KEY,
    model: "test-model",
    input: "input",
    questions: {},
    maxAttempts: 2,
    fetchImpl: async () => {
      calls++;
      return fakeResponse(429, {
        error: { message: "Please retry in 26s" },
      });
    },
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });

  assert.equal(calls, 2);
  assert.equal(result.ok, false);
  assert.equal(result.status, 429);
  assert.equal(result.attempts, 2);
  assert.equal(result.retryDelayMs, 26000);
  assert.ok(sleeps.some((ms) => ms >= 26000), `sleeps: ${JSON.stringify(sleeps)}`);
});

test("callDecisions does not retry HTTP 400 and redacts the key", async () => {
  let calls = 0;
  const sleeps = [];
  const fetchImpl = async () => {
    calls++;
    return fakeResponse(400, { error: { message: `bad request ${SECRET_KEY}` } });
  };

  const result = await callDecisions({
    apiKey: SECRET_KEY,
    model: "test-model",
    input: "input",
    questions: {},
    fetchImpl,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });

  assert.equal(calls, 1);
  assert.deepEqual(sleeps, []);
  assert.equal(result.ok, false);
  assert.equal(result.status, 400);
  assert.equal(result.attempts, 1);
  assert.equal(result.answers, null);
  assert.equal(result.usage, null);
  assert.match(result.error, /http 400/);
  assert.ok(result.error.includes("bad request"));
  assert.ok(!result.error.includes(SECRET_KEY));
});

test("callDecisions retries network throws up to maxAttempts without leaking key", async () => {
  let calls = 0;
  const sleeps = [];
  const fetchImpl = async () => {
    calls++;
    throw new Error(`network down ${SECRET_KEY}`);
  };

  const result = await callDecisions({
    apiKey: SECRET_KEY,
    model: "test-model",
    input: "input",
    questions: {},
    fetchImpl,
    maxAttempts: 3,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });

  assert.equal(calls, 3);
  assert.deepEqual(sleeps, [250, 500]);
  assert.equal(result.ok, false);
  assert.equal(result.attempts, 3);
  assert.equal(result.answers, null);
  assert.equal(result.usage, null);
  assert.equal(typeof result.latencyMs, "number");
  assert.ok(typeof result.error === "string" && result.error.length > 0);
  assert.ok(!result.error.includes(SECRET_KEY));
});

test("callDecisions returns an error after the last retryable HTTP failure", async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls++;
    return fakeResponse(503, { error: { message: "unavailable" } });
  };

  const result = await callDecisions({
    apiKey: SECRET_KEY,
    model: "test-model",
    input: "input",
    questions: {},
    fetchImpl,
    maxAttempts: 2,
    sleep: async () => {},
  });

  assert.equal(calls, 2);
  assert.equal(result.ok, false);
  assert.equal(result.status, 503);
  assert.equal(result.attempts, 2);
  assert.match(result.error, /http 503/);
  assert.ok(result.error.includes("unavailable"));
  assert.ok(!result.error.includes(SECRET_KEY));
});

// --- buildRequests ---------------------------------------------------------

test("buildRequests baseline phase yields 24 specs with 37-label choice questions", () => {
  const specs = buildAll(["baseline"]);
  assert.equal(specs.length, 24);

  const models = new Set();
  for (const spec of specs) {
    assert.equal(spec.phase, "baseline");
    assert.ok(
      spec.model === BASELINE_REFERENCE_MODEL || spec.model === DEFAULT_MODEL,
      spec.model,
    );
    models.add(spec.model);
    assert.deepEqual(Object.keys(spec.questions), ["skill"]);
    const question = spec.questions.skill;
    assert.deepEqual(Object.keys(question), ["type", "instructions", "criteria"]);
    assert.equal(question.type, "choice");
    assert.equal(question.instructions, ROUTER_INSTRUCTIONS);
    const criteriaKeys = Object.keys(question.criteria);
    assert.equal(criteriaKeys.length, 37);
    assert.equal(criteriaKeys[36], "none");
    assert.equal(question.criteria.none, NONE_LABEL);
    assert.equal(spec.split, null);
    assert.equal(spec.category, null);
    assert.equal(spec.arm, null);
    assert.equal(spec.variant, null);
    assert.deepEqual(spec.meta, {});
  }
  assert.deepEqual([...models].sort(), [BASELINE_REFERENCE_MODEL, DEFAULT_MODEL].sort());

  const byModel = new Map();
  for (const spec of specs) {
    byModel.set(spec.model, (byModel.get(spec.model) ?? 0) + 1);
  }
  assert.equal(byModel.get(BASELINE_REFERENCE_MODEL), 12);
  assert.equal(byModel.get(DEFAULT_MODEL), 12);
});

test("buildRequests determinism phase yields 36 candidate specs with reverse criteria order", () => {
  const specs = buildAll(["determinism"]);
  assert.equal(specs.length, 36);
  for (const spec of specs) {
    assert.equal(spec.phase, "determinism");
    assert.equal(spec.model, DEFAULT_MODEL);
    assert.equal(spec.arm, null);
    assert.ok(["original", "repeat", "reverse"].includes(spec.variant));
    assert.equal(spec.split, null);
    assert.equal(spec.category, null);
    assert.deepEqual(Object.keys(spec.questions), ["skill"]);
    assert.equal(spec.questions.skill.type, "choice");
    assert.equal(spec.questions.skill.instructions, ROUTER_INSTRUCTIONS);
  }

  for (const entry of baseline) {
    const promptSpecs = specs.filter((spec) => spec.promptId === entry.id);
    assert.equal(promptSpecs.length, 3, entry.id);
    const original = promptSpecs.find((spec) => spec.variant === "original");
    const repeat = promptSpecs.find((spec) => spec.variant === "repeat");
    const reverse = promptSpecs.find((spec) => spec.variant === "reverse");
    assert.ok(original && repeat && reverse, entry.id);

    assert.deepEqual(repeat.questions.skill, original.questions.skill);
    assert.equal(
      reverse.questions.skill.instructions,
      original.questions.skill.instructions,
    );
    const originalKeys = Object.keys(original.questions.skill.criteria);
    const reverseKeys = Object.keys(reverse.questions.skill.criteria);
    assert.deepEqual(reverseKeys, [...originalKeys].reverse());
    assert.equal(originalKeys.length, 37);
    for (const key of originalKeys) {
      assert.equal(
        reverse.questions.skill.criteria[key],
        original.questions.skill.criteria[key],
      );
    }
  }
});

test("buildRequests keychannel phase yields 80 specs with real/alias questions", () => {
  const specs = buildAll(["keychannel"]);
  assert.equal(specs.length, 80);
  for (const spec of specs) {
    assert.equal(spec.phase, "keychannel");
    assert.equal(spec.model, DEFAULT_MODEL);
    assert.deepEqual(Object.keys(spec.questions), ["real", "alias_id", "alias_desc"]);
    for (const name of ["real", "alias_id", "alias_desc"]) {
      const question = spec.questions[name];
      assert.deepEqual(Object.keys(question), ["type", "instructions", "criteria"]);
      assert.equal(question.type, "choice");
      assert.equal(question.instructions, ROUTER_INSTRUCTIONS);
      assert.equal(Object.keys(question.criteria).length, 37);
    }
    assert.equal(Object.keys(spec.questions.real.criteria).length, 37);
    assert.equal(Object.hasOwn(spec.questions.real.criteria, "none"), true);
    assert.ok(Array.isArray(spec.meta.label_order));
    assert.equal(spec.meta.label_order.length, 37);
    assert.ok(Array.isArray(spec.meta.alias_keys));
    assert.deepEqual(spec.meta.alias_keys, aliasKeys(37));
    assert.equal(spec.split !== undefined, true);
    assert.equal(spec.category !== undefined, true);
    assert.equal(spec.expected !== undefined, true);
  }
});

test("buildRequests arms phase yields 80 Arm A and 80 Arm B specs", () => {
  const specs = buildAll(["arms"]);
  assert.equal(specs.length, 160);
  const armA = specs.filter((spec) => spec.arm === "A");
  const armB = specs.filter((spec) => spec.arm === "B");
  assert.equal(armA.length, 80);
  assert.equal(armB.length, 80);

  for (const spec of armA) {
    assert.equal(spec.phase, "arms");
    assert.equal(spec.model, DEFAULT_MODEL);
    assert.deepEqual(Object.keys(spec.questions), ["skill"]);
    const question = spec.questions.skill;
    assert.deepEqual(Object.keys(question), ["type", "instructions", "criteria"]);
    assert.equal(question.type, "choice");
    assert.equal(question.instructions, ROUTER_INSTRUCTIONS);
    assert.equal(Object.keys(question.criteria).length, 37);
    assert.equal(question.criteria.none, NONE_LABEL);
  }

  const catalogIds = skills.map((skill) => skill.id);
  for (const spec of armB) {
    assert.equal(spec.phase, "arms");
    assert.equal(spec.model, DEFAULT_MODEL);
    assert.deepEqual(Object.keys(spec.questions), ["skill", "scope"]);
    const skillQuestion = spec.questions.skill;
    assert.deepEqual(Object.keys(skillQuestion), ["type", "instructions", "criteria"]);
    assert.equal(skillQuestion.type, "choice");
    assert.equal(skillQuestion.instructions, ROUTER_INSTRUCTIONS);
    assert.equal(Object.keys(skillQuestion.criteria).length, 36);
    assert.equal(Object.hasOwn(skillQuestion.criteria, "none"), false);

    const scope = spec.questions.scope;
    assert.deepEqual(Object.keys(scope), ["type", "instructions", "criteria"]);
    assert.equal(scope.type, "noul");
    assert.ok(scope.instructions.startsWith(SCOPE_INSTRUCTIONS_HEAD));
    for (const id of catalogIds) assert.ok(scope.instructions.includes(id), id);
    assert.deepEqual(scope.criteria, {
      true_description: SCOPE_TRUE_DESCRIPTION,
      false_description: SCOPE_FALSE_DESCRIPTION,
    });
  }
});

test("buildRequests rotation phase yields 160 specs with rotations and scope questions", () => {
  const specs = buildAll(["rotation"]);
  assert.equal(specs.length, 160);
  const armA = specs.filter((spec) => spec.arm === "A");
  const armB = specs.filter((spec) => spec.arm === "B");
  assert.equal(armA.length, 80);
  assert.equal(armB.length, 80);

  const expectedLabelA = sortedKeys(buildRealCriteria(skills));
  const expectedLabelB = sortedKeys(buildSkillsOnlyCriteria(skills));
  assert.equal(expectedLabelA.length, 37);
  assert.equal(expectedLabelB.length, 36);

  for (const spec of armA) {
    assert.equal(spec.phase, "rotation");
    assert.equal(spec.model, DEFAULT_MODEL);
    assert.deepEqual(spec.meta.label_order, expectedLabelA);
    assert.deepEqual(spec.meta.rotation_keys, aliasKeys(37));
    assert.deepEqual(spec.meta.rotation_indices, [0, 1, 18, 36]);
    assert.equal(spec.meta.include_none, true);

    const keys = Object.keys(spec.questions);
    assert.deepEqual(keys, ["r00", "r01", "r18", "r36"]);
    for (const key of keys) {
      const question = spec.questions[key];
      assert.deepEqual(Object.keys(question), ["type", "instructions", "criteria"]);
      assert.equal(question.type, "choice");
      assert.equal(question.instructions, ROUTER_INSTRUCTIONS);
      assert.deepEqual(Object.keys(question.criteria), aliasKeys(37));
    }
    // Rotation 1 shifts slot 0 to label_order[1].
    assert.ok(
      spec.questions.r01.criteria.o01.startsWith(`${expectedLabelA[1]}: `),
      spec.questions.r01.criteria.o01,
    );
  }

  for (const spec of armB) {
    assert.equal(spec.phase, "rotation");
    assert.equal(spec.model, DEFAULT_MODEL);
    assert.deepEqual(spec.meta.label_order, expectedLabelB);
    assert.deepEqual(spec.meta.rotation_keys, aliasKeys(36));
    assert.deepEqual(spec.meta.rotation_indices, [0, 1, 18, 35]);
    assert.equal(spec.meta.include_none, false);

    const keys = Object.keys(spec.questions);
    assert.deepEqual(keys, ["r00", "r01", "r18", "r35", "scope"]);
    for (const key of ["r00", "r01", "r18", "r35"]) {
      const question = spec.questions[key];
      assert.equal(question.type, "choice");
      assert.deepEqual(Object.keys(question.criteria), aliasKeys(36));
    }
    const scope = spec.questions.scope;
    assert.deepEqual(Object.keys(scope), ["type", "instructions", "criteria"]);
    assert.equal(scope.type, "noul");
    assert.deepEqual(scope.criteria, {
      true_description: SCOPE_TRUE_DESCRIPTION,
      false_description: SCOPE_FALSE_DESCRIPTION,
    });
    assert.ok(scope.instructions.startsWith(SCOPE_INSTRUCTIONS_HEAD));
  }
});

test("buildRequests all phases produce 460 stable specs and copied prompt fields", () => {
  const specs = buildAll();
  assert.equal(specs.length, 460);
  for (const phase of ALL_PHASES) {
    assert.equal(
      specs.filter((spec) => spec.phase === phase).length,
      PHASE_COUNTS[phase],
      phase,
    );
  }

  const ids = specs.map((spec) => spec.id);
  assert.equal(new Set(ids).size, specs.length);
  assert.deepEqual(buildAll().map((spec) => spec.id), ids);

  const baselineById = new Map(baseline.map((entry) => [entry.id, entry]));
  const expandedById = new Map(expanded.map((entry) => [entry.id, entry]));
  for (const spec of specs) {
    assert.equal(typeof spec.id, "string");
    assert.ok(spec.id.startsWith(`${spec.phase}:${spec.model}:${spec.promptId}`), spec.id);
    const questionKeys = Object.keys(spec.questions);
    assert.ok(questionKeys.length >= 1);
    assert.deepEqual(Object.keys(spec).sort(), [
      "arm",
      "category",
      "expected",
      "id",
      "input",
      "meta",
      "model",
      "phase",
      "promptId",
      "questions",
      "split",
      "variant",
    ]);

    const source = expandedById.get(spec.promptId) ?? baselineById.get(spec.promptId);
    assert.ok(source, spec.promptId);
    assert.equal(spec.input, source.prompt.trim());
    assert.equal(spec.expected, source.expected);
    if (spec.phase === "baseline" || spec.phase === "determinism") {
      assert.equal(spec.split, null);
      assert.equal(spec.category, null);
    } else {
      assert.equal(spec.split, source.split);
      assert.equal(spec.category, source.category);
    }
  }
});

test("buildRequests trims long prompts and applies production compaction", () => {
  const longPrompt = `  ${"h".repeat(1500)}${"m".repeat(600)}${"t".repeat(500)}  `;
  const shortPrompt = "  short prompt  ";
  const syntheticBaseline = [
    { id: "B01", prompt: longPrompt, expected: "none" },
    { id: "B02", prompt: shortPrompt, expected: "none" },
  ];
  const specs = buildRequests({
    phases: ["baseline"],
    model: DEFAULT_MODEL,
    baselineReferenceModel: BASELINE_REFERENCE_MODEL,
    baseline: syntheticBaseline,
    expanded: [],
    skills,
  });
  assert.equal(specs.length, 4);
  const long = specs.find((spec) => spec.promptId === "B01");
  const short = specs.find((spec) => spec.promptId === "B02");
  assert.equal(
    long.input,
    `${"h".repeat(1500)}\n[...truncated...]\n${"t".repeat(500)}`,
  );
  assert.equal(short.input, "short prompt");
});

// --- executeRun ------------------------------------------------------------

test("executeRun writes pinned JSONL lines and manifest, isolates errors, bounds concurrency", async () => {
  const outDir = await mkdtemp(join(tmpdir(), "skill-router-runner-"));
  try {
    const phases = ["baseline"];
    const specs = buildAll(phases);
    const failingInput = baseline[2].prompt.trim();
    const logs = [];
    let active = 0;
    let maxActive = 0;

    const fetchImpl = async (url, init) => {
      active++;
      if (active > maxActive) maxActive = active;
      try {
        await new Promise((resolvePromise) => setImmediate(resolvePromise));
        const body = JSON.parse(init.body);
        if (body.model === DEFAULT_MODEL && body.input === failingInput) {
          return fakeResponse(400, { error: { message: `bad ${SECRET_KEY}` } });
        }
        return fakeResponse(200, {
          answers: {
            skill: {
              choice: "none",
              probabilities: { none: 0.9, a: 0.1 },
              confidence: 0.9,
            },
          },
          usage: { total_input_tokens: 7, total_output_tokens: 3 },
        });
      } finally {
        active--;
      }
    };

    const result = await executeRun({
      apiKey: SECRET_KEY,
      model: DEFAULT_MODEL,
      baselineReferenceModel: BASELINE_REFERENCE_MODEL,
      phases,
      baseline,
      expanded,
      skills,
      outDir,
      runId: "test-run",
      concurrency: 2,
      timeoutMs: 1000,
      maxAttempts: 1,
      fetchImpl,
      sleep: async () => {},
      log: (message) => logs.push(String(message)),
    });

    assert.equal(typeof result.responsesPath, "string");
    assert.equal(result.responsesPath, join(outDir, "responses.jsonl"));
    assert.ok(maxActive <= 2, `active count exceeded concurrency: ${maxActive}`);
    assert.ok(maxActive >= 1);

    const rawJsonl = await readFile(result.responsesPath, "utf8");
    const manifestRaw = await readFile(join(outDir, "manifest.json"), "utf8");
    assert.ok(!rawJsonl.includes(SECRET_KEY), "JSONL must not contain the API key");
    assert.ok(!manifestRaw.includes(SECRET_KEY), "manifest must not contain the API key");
    for (const message of logs) {
      assert.ok(!message.includes(SECRET_KEY), `log leaked key: ${message}`);
    }

    const lines = rawJsonl
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line));
    assert.equal(lines.length, 24);
    for (const line of lines) {
      for (const field of LINE_FIELDS) {
        assert.ok(Object.hasOwn(line, field), `missing field ${field}`);
      }
    }

    const specsById = new Map(specs.map((spec) => [spec.id, spec]));
    for (const line of lines) {
      const spec = specsById.get(line.request_id);
      assert.ok(spec, `unknown request_id ${line.request_id}`);
      assert.equal(line.phase, spec.phase);
      assert.equal(line.model, spec.model);
      assert.equal(line.prompt_id, spec.promptId);
      assert.equal(line.split, spec.split);
      assert.equal(line.category, spec.category);
      assert.equal(line.expected, spec.expected);
      assert.equal(line.arm, spec.arm);
      assert.equal(line.variant, spec.variant);
      assert.deepEqual(line.meta, spec.meta);
      assert.equal(typeof line.latency_ms, "number");
      assert.equal(
        line.request_sha256,
        sha256(
          canonicalize({
            model: spec.model,
            input: spec.input,
            questions: spec.questions,
          }),
        ),
      );
    }

    const okLines = lines.filter((line) => line.ok);
    const errorLines = lines.filter((line) => !line.ok);
    assert.equal(okLines.length, 23);
    assert.equal(errorLines.length, 1);
    for (const line of okLines) {
      assert.equal(line.http_status, 200);
      assert.equal(line.attempts, 1);
      assert.equal(line.error, null);
      assert.deepEqual(line.answers, {
        skill: {
          choice: "none",
          probabilities: { none: 0.9, a: 0.1 },
          confidence: 0.9,
        },
      });
      assert.deepEqual(line.usage, { total_input_tokens: 7, total_output_tokens: 3 });
    }
    const failed = errorLines[0];
    assert.equal(failed.http_status, 400);
    assert.equal(failed.attempts, 1);
    assert.equal(failed.answers, null);
    assert.equal(failed.usage, null);
    assert.match(failed.error, /http 400/);

    const manifest = JSON.parse(manifestRaw);
    assert.deepEqual(result.manifest, manifest);
    assert.equal(manifest.total, 24);
    assert.equal(manifest.ok, 23);
    assert.equal(manifest.errors, 1);
    assert.equal(manifest.total_input_tokens, 23 * 7);
    assert.deepEqual(
      [...manifest.models].sort(),
      [BASELINE_REFERENCE_MODEL, DEFAULT_MODEL].sort(),
    );
    assert.deepEqual(manifest.phases, { baseline: 24 });
    assert.equal(typeof manifest.started_at, "string");
    assert.equal(typeof manifest.finished_at, "string");
    assert.ok(Number.isFinite(Date.parse(manifest.started_at)));
    assert.ok(Number.isFinite(Date.parse(manifest.finished_at)));
    assert.ok(Date.parse(manifest.finished_at) >= Date.parse(manifest.started_at));
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
});

test("executeRun shares a 429 cooldown across workers before starting the next spec", async () => {
  const outDir = await mkdtemp(join(tmpdir(), "skill-router-cooldown-"));
  try {
    const phases = ["baseline"];
    const events = [];
    const sleeps = [];
    let fetchCount = 0;

    const fetchImpl = async (url, init) => {
      const index = fetchCount++;
      events.push({ type: "fetch", index });
      if (index === 0) {
        return fakeResponse(429, {
          error: { message: "Rate limit exceeded. Please retry in 26s." },
        });
      }
      return fakeResponse(200, {
        answers: { skill: { choice: "none" } },
        usage: { total_input_tokens: 1 },
      });
    };

    await executeRun({
      apiKey: SECRET_KEY,
      model: DEFAULT_MODEL,
      baselineReferenceModel: BASELINE_REFERENCE_MODEL,
      phases,
      baseline,
      expanded,
      skills,
      outDir,
      runId: "cooldown-run",
      concurrency: 2,
      maxAttempts: 1,
      fetchImpl,
      sleep: async (ms) => {
        sleeps.push(ms);
        events.push({ type: "sleep", ms });
      },
    });

    const firstFetch = events.findIndex(
      (event) => event.type === "fetch" && event.index === 0,
    );
    const secondFetch = events.findIndex(
      (event) => event.type === "fetch" && event.index === 1,
    );
    const cooldown = events.findIndex(
      (event) => event.type === "sleep" && event.ms >= 26000,
    );
    assert.ok(firstFetch >= 0 && secondFetch >= 0 && cooldown >= 0);
    assert.ok(
      firstFetch < cooldown && cooldown < secondFetch,
      `cooldown must gate the next spec: ${JSON.stringify(events.slice(0, 5))}`,
    );
    // The deadline is set to failure time + 26000ms + 1000ms buffer; the
    // recorded wait is the remaining time, so allow a small elapsed delta.
    assert.ok(
      sleeps.some((ms) => ms >= 26900),
      `expected ~27000ms cooldown: ${JSON.stringify(sleeps.slice(0, 3))}`,
    );

    const lines = (await readFile(join(outDir, "responses.jsonl"), "utf8"))
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line));
    assert.equal(lines.length, 24);
    assert.equal(lines[0].ok, false);
    assert.equal(lines[0].http_status, 429);
    assert.equal(lines[0].attempts, 1);
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
});

// --- run.mjs CLI -----------------------------------------------------------

test("estimateRequestTokens follows the request payload size", () => {
  const specs = buildAll();
  const baselineSpec = specs.find((spec) => spec.phase === "baseline");
  const keychannelSpec = specs.find((spec) => spec.phase === "keychannel");
  // Measured usage: baseline ~2160, keychannel ~6550 input tokens.
  const baselineEstimate = estimateRequestTokens(baselineSpec);
  const keychannelEstimate = estimateRequestTokens(keychannelSpec);
  assert.ok(
    baselineEstimate >= 1000 && baselineEstimate <= 3500,
    `baseline estimate: ${baselineEstimate}`,
  );
  assert.ok(
    keychannelEstimate >= 4500 && keychannelEstimate <= 9000,
    `keychannel estimate: ${keychannelEstimate}`,
  );
  assert.ok(keychannelEstimate > baselineEstimate * 2);
});

test("executeRun paces requests with a token window and resumes a partial run", async () => {
  const outDir = await mkdtemp(join(tmpdir(), "skill-router-resume-"));
  try {
    const phases = ["baseline"];
    const specs = buildAll(phases);
    const failingId = specs[0].id;
    const failingInput = specs[0].input;
    let failOnce = true;
    let fetchCount = 0;
    const sleeps = [];

    const fetchImpl = async (url, init) => {
      fetchCount++;
      const body = JSON.parse(init.body);
      if (failOnce && body.input === failingInput) {
        failOnce = false;
        return fakeResponse(400, { error: { message: "bad request" } });
      }
      return fakeResponse(200, {
        answers: { skill: { choice: "none" } },
        usage: { total_input_tokens: 10 },
      });
    };

    const baseOptions = {
      apiKey: SECRET_KEY,
      model: DEFAULT_MODEL,
      baselineReferenceModel: BASELINE_REFERENCE_MODEL,
      phases,
      baseline,
      expanded,
      skills,
      outDir,
      runId: "resume-run",
      concurrency: 1,
      maxAttempts: 1,
      fetchImpl,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    };

    // Small budget: 3000 * 0.9 = 2700 tokens per minute, estimate 2200.
    // The second request must wait for the first window entry to expire.
    const first = await executeRun({ ...baseOptions, tokensPerMinute: 3000 });
    assert.equal(fetchCount, 24);
    assert.ok(
      sleeps.some((ms) => ms >= 55000),
      `expected a ~60s rate-limit wait: ${JSON.stringify(sleeps.slice(0, 4))}`,
    );
    assert.equal(first.manifest.total, 24);
    assert.equal(first.manifest.ok, 23);
    assert.equal(first.manifest.errors, 1);

    const firstLines = (await readFile(join(outDir, "responses.jsonl"), "utf8"))
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line));
    assert.equal(firstLines.length, 24);
    assert.equal(firstLines.filter((line) => !line.ok).length, 1);

    fetchCount = 0;
    const second = await executeRun({
      ...baseOptions,
      tokensPerMinute: 3000,
      resume: true,
    });
    assert.equal(fetchCount, 1, "resume must only retry the failed request");
    assert.equal(second.manifest.total, 24);
    assert.equal(second.manifest.ok, 24);
    assert.equal(second.manifest.errors, 0);
    assert.equal(second.manifest.total_input_tokens, 240);

    const secondLines = (await readFile(join(outDir, "responses.jsonl"), "utf8"))
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line));
    assert.equal(secondLines.length, 24, "one line per request after resume");
    const ids = secondLines.map((line) => line.request_id);
    assert.equal(new Set(ids).size, ids.length, "resume must not duplicate ids");
    assert.ok(secondLines.every((line) => line.ok));
    assert.ok(secondLines.some((line) => line.request_id === failingId));
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
});


test("run.mjs --dry-run prints JSON counts without keys or API access", async () => {
  const home = await mkdtemp(join(tmpdir(), "skill-router-home-"));
  try {
    const env = { ...process.env, HOME: home };
    delete env.GEMINI_API_KEY;
    delete env.SKILL_ROUTER_GEMINI_API_KEY;
    delete env.SKILL_ROUTER_ENV_FILE;
    delete env.SKILL_ROUTER_API_KEY_ENV;

    const child = spawnSync(process.execPath, ["evals/run.mjs", "--dry-run"], {
      cwd: REPO_ROOT,
      env,
      encoding: "utf8",
      timeout: 20000,
    });
    assert.equal(
      child.status,
      0,
      `dry-run failed: status=${child.status} stderr=${child.stderr}`,
    );
    const output = JSON.parse(child.stdout.trim());
    assert.deepEqual(output, {
      phases: PHASE_COUNTS,
      total: 460,
      questions: 1260,
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("run.mjs --dry-run never prints key values and supports --phases", async () => {
  const home = await mkdtemp(join(tmpdir(), "skill-router-home-"));
  try {
    const envFile = join(home, ".env");
    await writeFile(envFile, "GEMINI_API_KEY=SECRET_FILE_KEY_123\n", "utf8");
    const env = {
      ...process.env,
      HOME: home,
      GEMINI_API_KEY: SECRET_KEY,
      SKILL_ROUTER_GEMINI_API_KEY: "SECRET_ENV_KEY_456",
    };

    const child = spawnSync(
      process.execPath,
      [
        "evals/run.mjs",
        "--dry-run",
        "--phases",
        "baseline,arms",
        "--env-file",
        envFile,
      ],
      { cwd: REPO_ROOT, env, encoding: "utf8", timeout: 20000 },
    );
    assert.equal(
      child.status,
      0,
      `dry-run failed: status=${child.status} stderr=${child.stderr}`,
    );
    const combined = `${child.stdout}\n${child.stderr}`;
    assert.ok(!combined.includes(SECRET_KEY));
    assert.ok(!combined.includes("SECRET_ENV_KEY_456"));
    assert.ok(!combined.includes("SECRET_FILE_KEY_123"));
    const output = JSON.parse(child.stdout.trim());
    assert.deepEqual(output, {
      phases: { baseline: 24, arms: 160 },
      total: 184,
      questions: 264,
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("run.mjs normal mode fails fast on a missing API key", async () => {
  const home = await mkdtemp(join(tmpdir(), "skill-router-home-"));
  try {
    const env = { ...process.env, HOME: home };
    delete env.GEMINI_API_KEY;
    delete env.SKILL_ROUTER_GEMINI_API_KEY;
    delete env.SKILL_ROUTER_ENV_FILE;
    delete env.SKILL_ROUTER_API_KEY_ENV;

    const child = spawnSync(
      process.execPath,
      ["evals/run.mjs", "--out", join(home, "out"), "--no-analyze"],
      { cwd: REPO_ROOT, env, encoding: "utf8", timeout: 20000 },
    );
    assert.notEqual(child.status, 0);
    const combined = `${child.stdout}\n${child.stderr}`;
    assert.match(combined, /missing API key/i);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
