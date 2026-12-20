// API key loading for the eval runner. Never logs or prints values, and
// error messages name only env file paths, never values or the
// configured key name.

import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export const ENV_KEY_NAMES = ["GEMINI_API_KEY", "SKILL_ROUTER_GEMINI_API_KEY"];

export const DEFAULT_ENV_FILE = join(
  homedir(),
  ".config",
  "opencode",
  "plugins",
  "skill-router",
  ".env",
);

// Minimal `.env` parser: blank lines, `#` comments, optional `export `
// prefix, single/double quotes, and ` #` inline comments on unquoted
// values. Malformed lines are ignored. Matches the plugin parser.
export function parseEnvText(text) {
  const out = {};
  const source = typeof text === "string" ? text : "";
  for (const rawLine of source.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    line = line.replace(/^export\s+/, "");
    const match = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    const key = match[1];
    const raw = match[2].trim();
    let value;
    if (raw.startsWith('"')) {
      const end = raw.indexOf('"', 1);
      const inner = end >= 0 ? raw.slice(1, end) : raw.slice(1);
      value = inner
        .replace(/\\n/g, "\n")
        .replace(/\\r/g, "\r")
        .replace(/\\"/g, '"');
    } else if (raw.startsWith("'")) {
      const end = raw.indexOf("'", 1);
      value = end >= 0 ? raw.slice(1, end) : raw.slice(1);
    } else {
      value = raw.replace(/\s+#.*$/, "").trim();
    }
    out[key] = value;
  }
  return out;
}

// The configured key name is never echoed into an error: a user may put
// a secret in SKILL_ROUTER_API_KEY_ENV by mistake, even when that value
// looks like a valid identifier. Always use the fixed phrase.
function displayKeyName() {
  return "the configured key name";
}

function present(value) {
  return typeof value === "string" && value.length > 0;
}

// Resolve the API key in this order:
// 1. env GEMINI_API_KEY, then env SKILL_ROUTER_GEMINI_API_KEY;
// 2. the env file (`envFile` option, `env.SKILL_ROUTER_ENV_FILE`, or the
//    plugin default path), key name from `env.SKILL_ROUTER_API_KEY_ENV`,
//    then the file's `SKILL_ROUTER_API_KEY_ENV`, then "GEMINI_API_KEY";
// 3. the file's GEMINI_API_KEY.
// Returns `{ apiKey, source }`; source is `env:<NAME>` or `file:<path>`.
export async function loadApiKey({ env = process.env, envFile } = {}) {
  const environment = env ?? {};
  for (const name of ENV_KEY_NAMES) {
    if (present(environment[name])) {
      return { apiKey: environment[name], source: `env:${name}` };
    }
  }

  const path = envFile ?? environment.SKILL_ROUTER_ENV_FILE ?? DEFAULT_ENV_FILE;
  let text;
  try {
    text = await readFile(path, "utf8");
  } catch {
    throw new Error(
      `missing API key: no GEMINI_API_KEY in the environment, and env file ${path} could not be read. ` +
        `Set GEMINI_API_KEY, or add GEMINI_API_KEY to ${path}.`,
    );
  }

  const file = parseEnvText(text);
  const keyName =
    environment.SKILL_ROUTER_API_KEY_ENV ??
    file.SKILL_ROUTER_API_KEY_ENV ??
    "GEMINI_API_KEY";
  const value = file[keyName] ?? file.GEMINI_API_KEY;
  if (!present(value)) {
    throw new Error(
      `missing API key: env file ${path} has no value for ${displayKeyName(keyName)} or GEMINI_API_KEY. ` +
        `Set GEMINI_API_KEY in the environment, or add ${displayKeyName(keyName)} to ${path}.`,
    );
  }
  return { apiKey: value, source: `file:${path}` };
}
