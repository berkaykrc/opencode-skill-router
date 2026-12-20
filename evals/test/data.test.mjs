import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const readJson = (relativePath) =>
  JSON.parse(readFileSync(new URL(relativePath, import.meta.url), "utf8"));

const skills = readJson("../data/skills.json");
const baseline = readJson("../data/baseline.json");
const expanded = readJson("../data/expanded.json");

const EXPECTED_OVERRIDES = {
  "investigate-first":
    "Diagnose ambiguous failures before editing. Use ONLY when the cause is unknown or intermittent and NO fix will be made yet. Investigation only.",
  "systematic-debugging":
    "Use for any bug, test failure, or unexpected behavior where code WILL be fixed. Root-cause investigation followed by a fix. Supersedes investigate-first when a fix is intended.",
  "caveman-review":
    "Ultra-compressed code review comments: ONE LINE per finding, path:line problem. fix. Use when user asks for a review of a PR or diff in terse one-line format, or says 'review this PR' / '/review'.",
  "requesting-code-review":
    "Use when implementation is complete and you want a separate reviewer pass before merging. Full structured review. NOT one-line comments.",
  "verification-before-completion":
    "Prove existing completed work passes verification before claiming done or merging. Validation only, no new changes. (Covers verify-and-stop.)",
  migration:
    "Reversible compatibility transitions of schema, data, API, protocol, or dependency versions, with rollback planning, in the user's project code.",
  opencode:
    "OpenCode itself: opencode.json config shape (permissions, agents, MCP, skills, providers), CLI behavior, agent definitions, OpenCode troubleshooting.",
};

const BASELINE_EXPECTED = {
  B01: "systematic-debugging",
  B02: "test-driven-development",
  B03: "fedora-linux-expert",
  B04: "caveman-commit",
  B05: "caveman-review",
  B06: "none",
  B07: "brainstorming",
  B08: "writing-plans",
  B09: "verification-before-completion",
  B10: "safe-refactor",
  B11: "surgical-patch",
  B12: "opencode",
};

test("skills snapshot has 36 valid unique active skills", () => {
  assert.equal(skills.length, 36);
  const ids = new Set();
  for (const skill of skills) {
    assert.equal(typeof skill.id, "string");
    assert.ok(skill.id.length > 0);
    assert.match(skill.id, /^[a-z0-9_-]+$/);
    assert.ok(!ids.has(skill.id), `duplicate id: ${skill.id}`);
    ids.add(skill.id);
    assert.notEqual(skill.id, "none");
    assert.notEqual(skill.id, "verify-and-stop");
    assert.equal(typeof skill.description, "string");
    assert.ok(skill.description.length > 0, `empty description: ${skill.id}`);
  }
});

test("skills snapshot applies the 7 override descriptions verbatim", () => {
  const byId = new Map(skills.map((skill) => [skill.id, skill.description]));
  for (const [id, description] of Object.entries(EXPECTED_OVERRIDES)) {
    assert.equal(byId.get(id), description, id);
  }
});

test("baseline snapshot has 12 unique prompts and expected labels", () => {
  assert.equal(baseline.length, 12);
  assert.deepEqual(
    baseline.map((entry) => entry.id),
    Object.keys(BASELINE_EXPECTED),
  );
  const prompts = new Set();
  for (const entry of baseline) {
    assert.equal(typeof entry.prompt, "string");
    assert.ok(entry.prompt.trim().length > 0, `empty prompt: ${entry.id}`);
    assert.ok(!prompts.has(entry.prompt), `duplicate prompt: ${entry.id}`);
    prompts.add(entry.prompt);
    assert.equal(entry.expected, BASELINE_EXPECTED[entry.id], entry.id);
  }
});

test("expanded snapshot has 80 unique prompts disjoint from baseline", () => {
  assert.equal(expanded.length, 80);
  assert.deepEqual(
    expanded.map((entry) => entry.id),
    Array.from({ length: 80 }, (_, index) =>
      `E${String(index + 1).padStart(3, "0")}`,
    ),
  );
  const baselinePrompts = new Set(baseline.map((entry) => entry.prompt));
  const prompts = new Set();
  for (const entry of expanded) {
    assert.equal(typeof entry.prompt, "string");
    assert.ok(entry.prompt.trim().length > 0, `empty prompt: ${entry.id}`);
    assert.ok(!prompts.has(entry.prompt), `duplicate prompt: ${entry.id}`);
    assert.ok(
      !baselinePrompts.has(entry.prompt),
      `baseline/expanded overlap: ${entry.id}`,
    );
    prompts.add(entry.prompt);
  }
});

test("expanded snapshot has exact split and category counts", () => {
  const count = (predicate) => expanded.filter(predicate).length;
  assert.equal(count((entry) => entry.split === "dev"), 30);
  assert.equal(count((entry) => entry.split === "test"), 50);
  for (const entry of expanded) {
    assert.ok(
      entry.split === "dev" || entry.split === "test",
      `bad split: ${entry.id}`,
    );
  }
  const expected = {
    none: { total: 28, dev: 11, test: 17 },
    "near-tie": { total: 20, dev: 7, test: 13 },
    clear: { total: 32, dev: 12, test: 20 },
  };
  for (const [category, counts] of Object.entries(expected)) {
    assert.equal(count((entry) => entry.category === category), counts.total, category);
    assert.equal(
      count((entry) => entry.category === category && entry.split === "dev"),
      counts.dev,
      `${category} dev`,
    );
    assert.equal(
      count((entry) => entry.category === category && entry.split === "test"),
      counts.test,
      `${category} test`,
    );
  }
  for (const entry of expanded) {
    assert.ok(
      Object.hasOwn(expected, entry.category),
      `bad category: ${entry.id}`,
    );
  }
});

test("expanded expected labels are valid and consistent with category", () => {
  const skillIds = new Set(skills.map((skill) => skill.id));
  for (const entry of expanded) {
    assert.ok(
      entry.expected === "none" || skillIds.has(entry.expected),
      `unknown expected for ${entry.id}: ${entry.expected}`,
    );
    if (entry.category === "none") {
      assert.equal(entry.expected, "none", entry.id);
    } else {
      assert.notEqual(entry.expected, "none", entry.id);
    }
  }
});

test("clear prompts cover at least 28 distinct skill ids", () => {
  const clearSkills = new Set(
    expanded
      .filter((entry) => entry.category === "clear")
      .map((entry) => entry.expected),
  );
  assert.ok(
    clearSkills.size >= 28,
    `only ${clearSkills.size} distinct skill ids in clear prompts`,
  );
});
