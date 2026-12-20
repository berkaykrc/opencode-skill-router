// Criteria, alias, rotation, and scope question builders for the eval.

import {
  NONE_LABEL,
  SCOPE_FALSE_DESCRIPTION,
  SCOPE_INSTRUCTIONS_HEAD,
  SCOPE_TRUE_DESCRIPTION,
} from "./config.mjs";

function byteCompare(a, b) {
  return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

// Keys of `obj` in UTF-8 byte order (the order the API sorts `choice` keys).
export function sortedKeys(obj) {
  return Object.keys(obj ?? {}).sort(byteCompare);
}

// Skills in input order, then the synthetic `none` label last.
export function buildRealCriteria(skills) {
  const out = {};
  for (const skill of skills ?? []) {
    if (!skill || typeof skill.id !== "string" || !skill.id) continue;
    if (skill.id === "none") continue;
    out[skill.id] = skill.description;
  }
  out.none = NONE_LABEL;
  return out;
}

// Skills only, no synthetic `none` (Arm B choice question).
export function buildSkillsOnlyCriteria(skills) {
  const out = {};
  for (const skill of skills ?? []) {
    if (!skill || typeof skill.id !== "string" || !skill.id) continue;
    if (skill.id === "none") continue;
    out[skill.id] = skill.description;
  }
  return out;
}

// Mirrors production reverseCriteria(): reversed insertion order, same values.
export function reverseCriteria(criteria) {
  const out = {};
  for (const [id, text] of Object.entries(criteria ?? {}).reverse()) out[id] = text;
  return out;
}

// Neutral alias keys: o01, o02, ..., oNN.
export function aliasKeys(n) {
  const count = Number.isInteger(n) && n > 0 ? n : 0;
  return Array.from({ length: count }, (_, index) => `o${String(index + 1).padStart(2, "0")}`);
}

export function aliasText(id, description) {
  return `${id}: ${description}`;
}

// Criteria entries in sorted key order, ready for rotation.
export function sortedLabelEntries(criteria) {
  return sortedKeys(criteria).map((id) => ({
    id,
    description: criteria[id],
  }));
}

// Slot k receives entry `(k + rotation) % N`; value text is always
// `"<id>: <description>"` so content stays constant across rotations.
export function rotationCriteria(entries, rotation) {
  const list = Array.isArray(entries) ? entries : [];
  const size = list.length;
  const keys = aliasKeys(size);
  const shift =
    size > 0 && Number.isFinite(rotation)
      ? ((Math.trunc(rotation) % size) + size) % size
      : 0;
  const out = {};
  for (let slot = 0; slot < size; slot++) {
    const entry = list[(slot + shift) % size];
    out[keys[slot]] = aliasText(entry.id, entry.description);
  }
  return out;
}

// Three key-channel variants over the same sorted slot order:
// - real: real skill id key -> description;
// - alias_id: neutral key -> "<real_id>: <description>";
// - alias_desc: neutral key -> description only.
// Includes the synthetic `none` label.
export function keyChannelVariants(skills) {
  const real = buildRealCriteria(skills);
  const order = sortedKeys(real);
  const keys = aliasKeys(order.length);
  const alias_id = {};
  const alias_desc = {};
  for (let index = 0; index < order.length; index++) {
    const id = order[index];
    const description = real[id];
    alias_id[keys[index]] = aliasText(id, description);
    alias_desc[keys[index]] = description;
  }
  return { real, alias_id, alias_desc };
}

// Isolated `noul` scope question: instructions plus the full skill catalog.
export function buildScopeQuestion(skills) {
  const catalog = (skills ?? [])
    .map((skill) => `${skill.id}: ${skill.description}`)
    .join("\n");
  return {
    type: "noul",
    instructions: `${SCOPE_INSTRUCTIONS_HEAD}${catalog}`,
    criteria: {
      true_description: SCOPE_TRUE_DESCRIPTION,
      false_description: SCOPE_FALSE_DESCRIPTION,
    },
  };
}
