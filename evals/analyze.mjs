#!/usr/bin/env node
// CLI entry point for analyzing a finished Decision 2 eval run offline.
//
// Usage: node evals/analyze.mjs <responses.jsonl>
//          [--data-dir <dir>] [--out <report.md>] [--summary <summary.json>]
//          [--model <name>] [--reference-model <name>]

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { analyzeRun } from "./lib/analyze.mjs";
import { BASELINE_REFERENCE_MODEL, DEFAULT_MODEL } from "./lib/config.mjs";
import { renderReport } from "./lib/report.mjs";

const EVALS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(EVALS_DIR, "..");
const DEFAULT_DATA_DIR = join(REPO_ROOT, "evals", "data");

const USAGE = `Usage: node evals/analyze.mjs <responses.jsonl> [options]

Options:
  --data-dir <path>     Data directory (default: evals/data)
  --out <path>          Report path (default: report.md beside responses)
  --summary <path>      Summary path (default: summary.json beside responses)
  --model <name>        Candidate model (default: ${DEFAULT_MODEL})
  --reference-model <name>
                        Reference model (default: ${BASELINE_REFERENCE_MODEL})
  --help                Show this help
`;

function parseArgs(argv) {
  const args = {
    responsesPath: null,
    dataDir: null,
    out: null,
    summary: null,
    model: null,
    referenceModel: null,
    help: false,
  };
  let index = 0;
  while (index < argv.length) {
    const raw = argv[index++];
    if (!raw.startsWith("--")) {
      if (args.responsesPath !== null) throw new Error(`unexpected argument: ${raw}`);
      args.responsesPath = raw;
      continue;
    }
    if (raw === "--help") {
      args.help = true;
      continue;
    }
    let name = raw;
    let value;
    const equals = raw.indexOf("=");
    if (equals >= 0) {
      name = raw.slice(0, equals);
      value = raw.slice(equals + 1);
    }
    if (value === undefined) {
      if (index >= argv.length) throw new Error(`missing value for ${name}`);
      value = argv[index++];
    }
    switch (name) {
      case "--data-dir":
        args.dataDir = value;
        break;
      case "--out":
        args.out = value;
        break;
      case "--summary":
        args.summary = value;
        break;
      case "--model":
        args.model = value;
        break;
      case "--reference-model":
        args.referenceModel = value;
        break;
      default:
        throw new Error(`unknown option: ${name}`);
    }
  }
  return args;
}

async function readJsonFile(path) {
  return JSON.parse(await readFile(path, "utf8"));
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(USAGE);
    return;
  }
  if (args.responsesPath === null) {
    throw new Error("missing responses.jsonl path\n" + USAGE);
  }

  const responsesPath = resolve(process.cwd(), args.responsesPath);
  const dataDir = args.dataDir
    ? resolve(process.cwd(), args.dataDir)
    : DEFAULT_DATA_DIR;
  const reportPath = args.out
    ? resolve(process.cwd(), args.out)
    : join(dirname(responsesPath), "report.md");
  const summaryPath = args.summary
    ? resolve(process.cwd(), args.summary)
    : join(dirname(responsesPath), "summary.json");

  const [responsesText, baseline, expanded, skills] = await Promise.all([
    readFile(responsesPath, "utf8"),
    readJsonFile(join(dataDir, "baseline.json")),
    readJsonFile(join(dataDir, "expanded.json")),
    readJsonFile(join(dataDir, "skills.json")),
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
    baseline: Array.isArray(baseline) ? baseline : [],
    expanded: Array.isArray(expanded) ? expanded : [],
    skills: Array.isArray(skills) ? skills : [],
    model: args.model ?? undefined,
    referenceModel: args.referenceModel ?? undefined,
  });
  const report = renderReport(summary);

  await mkdir(dirname(reportPath), { recursive: true });
  await mkdir(dirname(summaryPath), { recursive: true });
  await writeFile(summaryPath, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
  await writeFile(reportPath, report, "utf8");
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`error: ${message}\n`);
  process.exitCode = 1;
});
