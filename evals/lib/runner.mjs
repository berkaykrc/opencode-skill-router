// Executes request specs with a bounded worker pool and writes JSONL output.

import { createHash } from "node:crypto";
import { mkdir, open, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { callDecisions } from "./api.mjs";
import {
  RATE_LIMIT_MARGIN,
  RATE_LIMIT_TOKENS_PER_MINUTE,
  RATE_LIMIT_WINDOW_MS,
  TOKEN_ESTIMATE_DEFAULT,
} from "./config.mjs";
import { buildRequests } from "./requests.mjs";

const COOLDOWN_BUFFER_MS = 1000;

function byteCompare(a, b) {
  return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort(byteCompare)) {
      if (value[key] !== undefined) out[key] = canonicalize(value[key]);
    }
    return out;
  }
  return value;
}

export function canonicalJson(value) {
  return JSON.stringify(canonicalize(value));
}

export function requestSha256(spec) {
  return createHash("sha256")
    .update(
      canonicalJson({
        model: spec.model,
        input: spec.input,
        questions: spec.questions,
      }),
    )
    .digest("hex");
}

function redactKey(text, apiKey) {
  const message = String(text ?? "request failed");
  if (typeof apiKey !== "string" || apiKey.length === 0) return message;
  return message.split(apiKey).join("[redacted]");
}

function usageTokens(usage) {
  const value = usage?.total_input_tokens;
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

// Conservative token estimate from the request payload (~4 chars per token).
// Measured runs: baseline ~2160, keychannel ~6550. A fixed default missed
// keychannel by 3x.
export function estimateRequestTokens(spec) {
  const size =
    (spec?.input?.length ?? 0) + JSON.stringify(spec?.questions ?? {}).length;
  return Math.max(64, Math.ceil(size / 4));
}

// Sliding-window token limiter, one window per model. A slot is reserved
// synchronously before any await, so concurrent workers see each other's
// reservations. Each caller waits at most once for its reservation.
function createRateLimiter({ tokensPerMinute, margin, windowMs, now }) {
  const limit = Number.isFinite(tokensPerMinute)
    ? tokensPerMinute
    : RATE_LIMIT_TOKENS_PER_MINUTE;
  const ratio = Number.isFinite(margin) ? margin : RATE_LIMIT_MARGIN;
  const budget = Math.max(1, Math.floor(limit * ratio));
  const span = Number.isFinite(windowMs) ? windowMs : RATE_LIMIT_WINDOW_MS;
  const windows = new Map();

  function entriesFor(model) {
    let list = windows.get(model);
    if (!list) {
      list = [];
      windows.set(model, list);
    }
    return list;
  }

  function prune(list, time) {
    while (list.length > 0 && time - list[0].at >= span) list.shift();
  }

  return {
    // Returns { entry, waitMs }. The entry is settled after the response.
    reserve(model, estimate = TOKEN_ESTIMATE_DEFAULT) {
      const list = entriesFor(model);
      const time = now();
      prune(list, time);
      const tokens =
        Number.isFinite(estimate) && estimate > 0
          ? Math.ceil(estimate)
          : TOKEN_ESTIMATE_DEFAULT;
      let used = list.reduce((sum, item) => sum + item.tokens, 0);
      let at = time;
      let index = 0;
      while (used + tokens > budget && index < list.length) {
        at = Math.max(at, list[index].at + span);
        used -= list[index].tokens;
        index++;
      }
      const entry = { at, tokens, model };
      list.push(entry);
      return { entry, waitMs: Math.max(0, at - time) };
    },
    settle(entry, tokens) {
      if (!entry) return;
      if (Number.isFinite(tokens) && tokens >= 0) entry.tokens = tokens;
    },
  };
}

export async function executeRun(options = {}, deps = {}) {
  const {
    apiKey,
    model,
    baselineReferenceModel,
    phases,
    baseline,
    expanded,
    skills,
    outDir,
    runId,
    concurrency = 3,
    timeoutMs,
    maxAttempts,
    tokensPerMinute,
    resume = false,
    fetchImpl,
    sleep,
    log,
  } = options ?? {};

  if (typeof outDir !== "string" || outDir.length === 0) {
    throw new Error("executeRun requires outDir");
  }

  const specs = buildRequests({
    phases,
    model,
    baselineReferenceModel,
    baseline,
    expanded,
    skills,
  });

  const fetchForRun = fetchImpl ?? deps.fetchImpl ?? fetch;
  const sleepForRun =
    sleep ?? deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const nowForRun = options.now ?? deps.now;
  const nowMs = typeof nowForRun === "function" ? nowForRun : () => Date.now();
  const call = deps.callDecisions ?? callDecisions;
  const logLine = typeof log === "function" ? log : () => {};
  const rawConcurrency = Number(concurrency);
  const poolSize =
    Number.isFinite(rawConcurrency) && rawConcurrency >= 1
      ? Math.trunc(rawConcurrency)
      : 3;

  await mkdir(outDir, { recursive: true });
  const responsesPath = join(outDir, "responses.jsonl");
  const manifestPath = join(outDir, "manifest.json");

  const limiter = createRateLimiter({
    tokensPerMinute,
    margin: options.rateLimitMargin ?? deps.rateLimitMargin,
    windowMs: options.rateLimitWindowMs ?? deps.rateLimitWindowMs,
    now: nowMs,
  });

  let nextIndex = 0;
  let cooldownNotBefore = 0;
  let completed = 0;
  let okCount = 0;
  let errorCount = 0;
  let totalInputTokens = 0;
  const phaseCounts = {};
  const models = new Set();

  for (const spec of specs) {
    phaseCounts[spec.phase] = (phaseCounts[spec.phase] ?? 0) + 1;
    models.add(spec.model);
  }

  // Resume keeps one line per request_id: ok lines are done, error lines are
  // dropped because those specs run again and write a fresh line.
  let pending = specs;
  if (resume) {
    const existing = [];
    try {
      const text = await readFile(responsesPath, "utf8");
      for (const rawLine of text.split(/\r?\n/)) {
        const trimmed = rawLine.trim();
        if (!trimmed) continue;
        try {
          existing.push(JSON.parse(trimmed));
        } catch {
          // Skip malformed lines instead of failing the run.
        }
      }
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    const lastById = new Map();
    for (const line of existing) {
      if (line?.request_id) lastById.set(line.request_id, line);
    }
    const kept = [];
    for (const line of lastById.values()) {
      if (line.ok) {
        kept.push(line);
        okCount++;
        totalInputTokens += usageTokens(line.usage);
      }
    }
    pending = specs.filter((spec) => !lastById.get(spec.id)?.ok);
    if (existing.length > 0) {
      await writeFile(
        responsesPath,
        kept.map((line) => `${JSON.stringify(line)}\n`).join(""),
        "utf8",
      );
      logLine(`resume: kept ${kept.length}, pending ${pending.length}`);
    }
  }

  const handle = await open(responsesPath, resume && okCount > 0 ? "a" : "w");
  let writeChain = Promise.resolve();
  const appendLine = (line) => {
    writeChain = writeChain.then(() =>
      handle.write(`${JSON.stringify(line)}\n`),
    );
    return writeChain;
  };

  const startedAt = new Date().toISOString();

  async function waitForCooldown() {
    // Yield so a worker finishing a 429 in the same tick can publish the
    // shared cooldown before another worker starts its next spec.
    await new Promise((resolvePromise) => setImmediate(resolvePromise));
    const remaining = cooldownNotBefore - nowMs();
    if (Number.isFinite(remaining) && remaining > 0) {
      await sleepForRun(remaining);
    }
  }

  async function processSpec(spec) {
    const estimate = estimateRequestTokens(spec);
    let lastEntry = null;
    let result;
    try {
      result = await call({
        apiKey,
        model: spec.model,
        input: spec.input,
        questions: spec.questions,
        fetchImpl: fetchForRun,
        sleep: sleepForRun,
        timeoutMs,
        maxAttempts,
        now: nowForRun,
        // Pace every HTTP attempt, including 429 retries.
        beforeAttempt: async () => {
          const reservation = limiter.reserve(spec.model, estimate);
          lastEntry = reservation.entry;
          if (reservation.waitMs > 0) await sleepForRun(reservation.waitMs);
        },
      });
    } catch (error) {
      result = {
        ok: false,
        status: null,
        answers: null,
        usage: null,
        error: redactKey(error instanceof Error ? error.message : error, apiKey),
        latencyMs: 0,
        attempts: 0,
      };
    }

    const usage = result?.usage ?? null;
    limiter.settle(
      lastEntry,
      typeof usage?.total_input_tokens === "number"
        ? usage.total_input_tokens
        : null,
    );

    const ok = Boolean(result?.ok);
    const answers = result?.answers ?? null;
    const status = result?.status ?? null;
    const error = ok ? (result?.error ?? null) : (result?.error ?? "request failed");
    const latencyMs =
      typeof result?.latencyMs === "number" && Number.isFinite(result.latencyMs)
        ? result.latencyMs
        : 0;
    const attempts = Number.isFinite(result?.attempts) ? result.attempts : 0;

    if (
      !ok &&
      status === 429 &&
      Number.isFinite(result?.retryDelayMs) &&
      result.retryDelayMs > 0
    ) {
      const until = nowMs() + result.retryDelayMs + COOLDOWN_BUFFER_MS;
      cooldownNotBefore = Math.max(cooldownNotBefore, until);
    }

    const line = {
      request_id: spec.id,
      phase: spec.phase,
      model: spec.model,
      prompt_id: spec.promptId,
      split: spec.split ?? null,
      category: spec.category ?? null,
      expected: spec.expected ?? null,
      arm: spec.arm ?? null,
      variant: spec.variant ?? null,
      meta: spec.meta ?? {},
      ok,
      http_status: status,
      answers,
      usage,
      latency_ms: latencyMs,
      attempts,
      error,
      request_sha256: requestSha256(spec),
    };

    await appendLine(line);

    if (ok) okCount++;
    else errorCount++;
    totalInputTokens += usageTokens(usage);
    completed++;
    logLine(
      `[${completed}/${pending.length}] ${spec.phase} ${spec.id} ` +
        `${ok ? "ok" : "error"} status=${status ?? "-"} attempts=${attempts} ` +
        `${Math.round(latencyMs)}ms`,
    );
  }

  async function worker() {
    for (;;) {
      const index = nextIndex++;
      if (index >= pending.length) return;
      await waitForCooldown();
      await processSpec(pending[index]);
    }
  }

  try {
    const workers = Array.from(
      { length: Math.min(poolSize, pending.length) },
      () => worker(),
    );
    await Promise.all(workers);
    await writeChain;
  } finally {
    await handle.close();
  }

  const finishedAt = new Date().toISOString();
  const manifest = {
    total: specs.length,
    ok: okCount,
    errors: errorCount,
    total_input_tokens: totalInputTokens,
    models: [...models].sort(byteCompare),
    phases: phaseCounts,
    started_at: startedAt,
    finished_at: finishedAt,
  };
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

  return { manifest, responsesPath };
}
