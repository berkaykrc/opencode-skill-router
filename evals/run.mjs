#!/usr/bin/env node
// CLI entry point for the Decision 2 skill routing evaluation runner.

import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { BASELINE_REFERENCE_MODEL, DEFAULT_MODEL } from "./lib/config.mjs";
import { loadApiKey } from "./lib/env.mjs";
import { PHASES, buildRequests } from "./lib/requests.mjs";
import { executeRun } from "./lib/runner.mjs";

const EVALS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(EVALS_DIR, "..");
const DEFAULT_DATA_DIR = join(REPO_ROOT, "evals", "data");

const USAGE = `Usage: node evals/run.mjs [options]

Options:
  --model <name>                    Candidate model (default: ${DEFAULT_MODEL})
  --baseline-reference-model <name> Reference model (default: ${BASELINE_REFERENCE_MODEL})
  --phases <list>                   Comma list (default: ${PHASES.join(",")})
  --data-dir <path>                 Data directory (default: evals/data)
  --out <path>                      Output directory (default: evals/runs/<run-id>)
  --run-id <id>                     Run id (default: UTC YYYYMMDD-HHmmss)
  --concurrency <n>                 Worker pool size (default: 3)
  --env-file <path>                 API key env file
  --api-key-env <name>              Key name inside the env file
  --timeout-ms <ms>                 Per-attempt HTTP timeout
  --max-attempts <n>                Maximum HTTP attempts
  --tokens-per-minute <n>           Input token budget per model per minute
                                    (default: 50000, the Free Tier limit)
  --resume                          Keep finished responses and retry the rest
  --no-analyze                      Skip summary.json and report.md generation
  --dry-run                         Print request/question counts and exit
`;

function parsePositiveInt(name, value, allowZero = false) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < (allowZero ? 0 : 1)) {
    throw new Error(`invalid value for ${name}: ${value}`);
  }
  return number;
}

function parsePositiveNumber(name, value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) {
    throw new Error(`invalid value for ${name}: ${value}`);
  }
  return number;
}

function parseArgs(argv) {
  const args = {
    model: DEFAULT_MODEL,
    baselineReferenceModel: BASELINE_REFERENCE_MODEL,
    phases: [...PHASES],
    dataDir: null,
    out: null,
    runId: null,
    concurrency: 3,
    envFile: null,
    apiKeyEnv: null,
    timeoutMs: undefined,
    maxAttempts: undefined,
    tokensPerMinute: undefined,
    resume: false,
    noAnalyze: false,
    dryRun: false,
    help: false,
  };

  let index = 0;
  while (index < argv.length) {
    const raw = argv[index++];
    if (!raw.startsWith("--")) {
      throw new Error(`unexpected argument: ${raw}`);
    }
    let name = raw;
    let value;
    const equals = raw.indexOf("=");
    if (equals >= 0) {
      name = raw.slice(0, equals);
      value = raw.slice(equals + 1);
    }

    if (name === "--no-analyze") {
      args.noAnalyze = true;
      continue;
    }
    if (name === "--resume") {
      args.resume = true;
      continue;
    }
    if (name === "--dry-run") {
      args.dryRun = true;
      continue;
    }
    if (name === "--help") {
      args.help = true;
      continue;
    }

    if (value === undefined) {
      if (index >= argv.length) throw new Error(`missing value for ${name}`);
      value = argv[index++];
    }

    switch (name) {
      case "--model":
        args.model = value;
        break;
      case "--baseline-reference-model":
        args.baselineReferenceModel = value;
        break;
      case "--phases": {
        const phases = value
          .split(",")
          .map((phase) => phase.trim())
          .filter(Boolean);
        if (phases.length === 0) throw new Error("--phases requires at least one phase");
        for (const phase of phases) {
          if (!PHASES.includes(phase)) throw new Error(`unknown phase: ${phase}`);
        }
        args.phases = [...new Set(phases)];
        break;
      }
      case "--data-dir":
        args.dataDir = value;
        break;
      case "--out":
        args.out = value;
        break;
      case "--run-id":
        args.runId = value;
        break;
      case "--concurrency":
        args.concurrency = parsePositiveInt(name, value);
        break;
      case "--env-file":
        args.envFile = value;
        break;
      case "--api-key-env":
        args.apiKeyEnv = value;
        break;
      case "--timeout-ms":
        args.timeoutMs = parsePositiveNumber(name, value);
        break;
      case "--max-attempts":
        args.maxAttempts = parsePositiveInt(name, value);
        break;
      case "--tokens-per-minute":
        args.tokensPerMinute = parsePositiveInt(name, value);
        break;
      default:
        throw new Error(`unknown option: ${name}`);
    }
  }
  return args;
}

function formatRunId(date = new Date()) {
  const pad = (value, width = 2) => String(value).padStart(width, "0");
  return (
    `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}` +
    `-${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`
  );
}

async function readDataFile(dataDir, name) {
  const text = await readFile(join(dataDir, name), "utf8");
  return JSON.parse(text);
}

async function loadData(dataDir) {
  const [skills, baseline, expanded] = await Promise.all([
    readDataFile(dataDir, "skills.json"),
    readDataFile(dataDir, "baseline.json"),
    readDataFile(dataDir, "expanded.json"),
  ]);
  return { skills, baseline, expanded };
}

let loadedKeyForRedaction = null;

function redactLoadedKey(message) {
  const text = String(message ?? "unknown error");
  const key = loadedKeyForRedaction;
  if (typeof key !== "string" || key.length === 0) return text;
  return text.split(key).join("[redacted]");
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(USAGE);
    return;
  }

  const dataDir = args.dataDir
    ? resolve(process.cwd(), args.dataDir)
    : DEFAULT_DATA_DIR;

  if (args.dryRun) {
    const { skills, baseline, expanded } = await loadData(dataDir);
    const specs = buildRequests({
      phases: args.phases,
      model: args.model,
      baselineReferenceModel: args.baselineReferenceModel,
      baseline,
      expanded,
      skills,
    });
    const phases = {};
    for (const phase of args.phases) phases[phase] = 0;
    let questions = 0;
    for (const spec of specs) {
      phases[spec.phase] = (phases[spec.phase] ?? 0) + 1;
      questions += Object.keys(spec.questions ?? {}).length;
    }
    process.stdout.write(
      `${JSON.stringify({ phases, total: specs.length, questions })}\n`,
    );
    return;
  }

  const runId = args.runId ?? formatRunId();
  const outDir = args.out
    ? resolve(process.cwd(), args.out)
    : join(REPO_ROOT, "evals", "runs", runId);

  const env = { ...process.env };
  if (args.apiKeyEnv) env.SKILL_ROUTER_API_KEY_ENV = args.apiKeyEnv;
  const loaded = await loadApiKey({
    env,
    envFile: args.envFile ?? undefined,
  });
  loadedKeyForRedaction = loaded.apiKey;

  const { skills, baseline, expanded } = await loadData(dataDir);
  const log = (message) => {
    process.stderr.write(`${message}\n`);
  };
  log(`run ${runId} -> ${outDir}`);

  const result = await executeRun({
    apiKey: loaded.apiKey,
    model: args.model,
    baselineReferenceModel: args.baselineReferenceModel,
    phases: args.phases,
    baseline,
    expanded,
    skills,
    outDir,
    runId,
    concurrency: args.concurrency,
    timeoutMs: args.timeoutMs,
    maxAttempts: args.maxAttempts,
    tokensPerMinute: args.tokensPerMinute,
    resume: args.resume,
    log,
  });

  if (!args.noAnalyze) {
    const { writeAnalysis } = await import("./lib/analyze.mjs");
    await writeAnalysis({
      responsesPath: result.responsesPath,
      baselinePath: join(dataDir, "baseline.json"),
      expandedPath: join(dataDir, "expanded.json"),
      skillsPath: join(dataDir, "skills.json"),
      outDir,
      model: args.model,
      referenceModel: args.baselineReferenceModel,
    });
  }
  log(`wrote ${result.responsesPath}`);
}

main().catch((error) => {
  const message = redactLoadedKey(error instanceof Error ? error.message : error);
  process.stderr.write(`error: ${message}\n`);
  process.exitCode = 1;
});
