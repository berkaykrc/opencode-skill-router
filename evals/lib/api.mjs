// Decisions API client with bounded retries and key-safe errors.

import { API_URL, HTTP_TIMEOUT_MS, MAX_ATTEMPTS } from "./config.mjs";

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const RETRY_BUFFER_MS = 1000;

function safeText(value) {
  if (typeof value === "string") return value;
  if (value instanceof Error) return value.message;
  try {
    return String(value);
  } catch {
    return "unknown error";
  }
}

function redact(text, apiKey) {
  const message = safeText(text);
  if (typeof apiKey !== "string" || apiKey.length === 0) return message;
  return message.split(apiKey).join("[redacted]");
}

async function readJsonSafe(res) {
  if (typeof res?.json === "function") {
    try {
      return await res.json();
    } catch {
      return null;
    }
  }
  if (typeof res?.text === "function") {
    try {
      const text = await res.text();
      return typeof text === "string" && text.trim() ? JSON.parse(text) : null;
    } catch {
      return null;
    }
  }
  return null;
}

function errorDetail(body) {
  if (!body || typeof body !== "object") return "";
  const error = body.error;
  if (error && typeof error === "object" && typeof error.message === "string") {
    return error.message;
  }
  if (typeof error === "string") return error;
  if (typeof body.message === "string") return body.message;
  return "";
}

function statusOf(res) {
  if (Number.isInteger(res?.status)) return res.status;
  if (res?.ok === true) return 200;
  return null;
}

function okOf(res, status) {
  if (typeof res?.ok === "boolean") return res.ok;
  return status !== null && status >= 200 && status < 300;
}

// Read the server's own retry delay so we do not hammer a rate-limited endpoint.
function parseRetryDelayMs(res, detail) {
  // Fake test responses may not expose headers, so guard the getter.
  if (typeof res?.headers?.get === "function") {
    try {
      const raw = res.headers.get("retry-after");
      if (raw !== null && raw !== undefined) {
        const text = String(raw).trim();
        if (/^\d+$/.test(text)) {
          const seconds = Number(text);
          if (Number.isFinite(seconds)) return seconds * 1000;
        }
        const at = Date.parse(text);
        if (Number.isFinite(at) && at > Date.now()) return at - Date.now();
      }
    } catch {
      // Ignore malformed header values and fall through to the message text.
    }
  }
  const match = /retry in (\d+)s/i.exec(safeText(detail));
  return match ? Number(match[1]) * 1000 : 0;
}

export async function callDecisions({
  apiKey,
  model,
  input,
  questions,
  fetchImpl = fetch,
  sleep,
  beforeAttempt,
  timeoutMs = HTTP_TIMEOUT_MS,
  maxAttempts = MAX_ATTEMPTS,
  apiUrl = API_URL,
  now = () => performance.now(),
} = {}) {
  const wait = typeof sleep === "function" ? sleep : defaultSleep;
  const limit = Number.isFinite(maxAttempts)
    ? Math.max(1, Math.trunc(maxAttempts))
    : MAX_ATTEMPTS;
  const requestBody = JSON.stringify({ model, input, questions });
  const headers = {
    "x-goog-api-key": apiKey,
    "Content-Type": "application/json",
  };

  let attempts = 0;
  let lastStatus = null;
  let lastError = null;
  let latencyMs = 0;
  let retryDelayMs = 0;

  for (let attempt = 1; attempt <= limit; attempt++) {
    attempts = attempt;
    // Optional async hook for callers that pace or gate each HTTP attempt.
    if (typeof beforeAttempt === "function") await beforeAttempt(attempt);
    const startedAt = now();
    let res;
    try {
      res = await fetchImpl(apiUrl, {
        method: "POST",
        headers,
        body: requestBody,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const elapsed = now() - startedAt;
      latencyMs = Number.isFinite(elapsed) ? elapsed : 0;
      lastError = redact(`network error: ${safeText(error)}`, apiKey);
      if (attempt < limit) {
        await wait(250 * 2 ** (attempt - 1));
        continue;
      }
      return {
        ok: false,
        status: null,
        answers: null,
        usage: null,
        error: lastError,
        latencyMs,
        attempts,
      };
    }

    const status = statusOf(res);
    const ok = okOf(res, status);
    lastStatus = status;

    if (status === 429 || (status !== null && status >= 500)) {
      const body = await readJsonSafe(res);
      const detail = errorDetail(body);
      const elapsed = now() - startedAt;
      latencyMs = Number.isFinite(elapsed) ? elapsed : 0;
      lastError = redact(
        `http ${status}${detail ? `: ${detail}` : ""}`,
        apiKey,
      );
      let waitMs = 250 * 2 ** (attempt - 1);
      if (status === 429) {
        retryDelayMs = parseRetryDelayMs(res, detail);
        if (retryDelayMs > 0) {
          waitMs = Math.max(waitMs, retryDelayMs + RETRY_BUFFER_MS);
        }
      }
      if (attempt < limit) {
        await wait(waitMs);
        continue;
      }
      return {
        ok: false,
        status,
        answers: null,
        usage: null,
        error: lastError,
        latencyMs,
        attempts,
        retryDelayMs,
      };
    }

    if (!ok) {
      const body = await readJsonSafe(res);
      const detail = errorDetail(body);
      const elapsed = now() - startedAt;
      latencyMs = Number.isFinite(elapsed) ? elapsed : 0;
      return {
        ok: false,
        status,
        answers: null,
        usage: null,
        error: redact(`http ${status}${detail ? `: ${detail}` : ""}`, apiKey),
        latencyMs,
        attempts,
      };
    }

    const body = await readJsonSafe(res);
    const data = body && typeof body === "object" ? body : {};
    const elapsed = now() - startedAt;
    latencyMs = Number.isFinite(elapsed) ? elapsed : 0;
    return {
      ok: true,
      status: lastStatus,
      answers: data.answers ?? null,
      usage: data.usage ?? null,
      error: null,
      latencyMs,
      attempts,
      retryDelayMs,
    };
  }

  return {
    ok: false,
    status: lastStatus,
    answers: null,
    usage: null,
    error: redact(lastError ?? "request failed", apiKey),
    latencyMs,
    attempts,
  };
}
