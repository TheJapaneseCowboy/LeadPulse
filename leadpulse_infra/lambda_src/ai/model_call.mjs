/**
 * Model call hardening — bounded, status-aware wrapper around the Anthropic
 * Messages API (pure: fetch, sleep and log are injected, so tests run with no
 * network and no real waiting).
 *
 * Why: the previous inline `fetch` had no timeout and no retry. A hung
 * connection ran until the 240 s Lambda kill and stalled the whole SQS batch
 * (up to 5 leads); a 429/529 threw at once, the record went to
 * batchItemFailures and was retried only after the ~1500 s SQS visibility
 * timeout. Now every attempt is capped by AbortSignal.timeout and transient
 * failures are retried in-process with a short backoff.
 *
 * Worst case (defaults): 3 attempts × 30 s + 1 s + 2 s backoff = 93 s; with
 * a server `retry-after` on both retries the backoff is capped at 10 s each,
 * so 110 s — well inside the 240 s Lambda timeout.
 *
 * Retried:      429, 529, any 5xx, network errors (fetch rejects), timeouts.
 * Not retried:  any other 4xx (400/401/403/404/413 …), malformed JSON body.
 */

const ENDPOINT = "https://api.anthropic.com/v1/messages";
const API_VERSION = "2023-06-01";

export const DEFAULT_TIMEOUT_MS   = 30_000;
export const DEFAULT_RETRIES      = 2;
export const DEFAULT_BACKOFF_MS   = [1000, 2000];
export const RETRY_AFTER_CAP_MS   = 10_000;
export const MAX_HISTORY_TURNS    = 40;

/**
 * Worst case one callModel() can take with the defaults: every attempt runs
 * to its timeout and every backoff is the server-capped retry-after.
 *   3 × 30 s + 2 × 10 s = 110 s.
 */
export function worstCaseCallMs({ timeoutMs = DEFAULT_TIMEOUT_MS, retries = DEFAULT_RETRIES, retryAfterCapMs = RETRY_AFTER_CAP_MS } = {}) {
  const attempts = 1 + Math.max(0, retries);
  return attempts * timeoutMs + Math.max(0, retries) * retryAfterCapMs;
}

/**
 * Remaining Lambda time a record needs before the handler may START it: the
 * worst-case model call plus headroom for the DynamoDB / Twilio / invoke
 * round trips of one turn. The ai handler processes its SQS batch
 * sequentially inside one 240 s run (lambda.tf), so a record is started only
 * when it can finish even in the worst case; otherwise it is reported as a
 * batch item failure untouched (no turn marker, no model call) and SQS
 * redelivers it, instead of the whole run being killed mid-turn.
 * 240 s admits two worst-case records back to back (240 − 110 = 130 ≥ 125).
 */
export const RECORD_TIME_BUDGET_MS = worstCaseCallMs() + 15_000;

/** True when a record may be started with `remainingMs` left in the run (Infinity / non-number = no limit known). */
export function hasTimeBudget(remainingMs, budgetMs = RECORD_TIME_BUDGET_MS) {
  if (typeof remainingMs !== "number" || Number.isNaN(remainingMs)) return true;
  return remainingMs >= budgetMs;
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const defaultLog   = (entry) => console.log(JSON.stringify({ ...entry, ts: Date.now() }));

/** 429 (rate limit), 529 (overloaded) and every 5xx are transient. */
export function isRetryableStatus(status) {
  return status === 429 || status === 529 || (status >= 500 && status <= 599);
}

/** AbortSignal.timeout rejects with TimeoutError (AbortError on older runtimes). */
export function isTimeoutError(err) {
  const name = err?.name;
  return name === "TimeoutError" || name === "AbortError";
}

/**
 * Parse a `retry-after` header into a capped delay in ms, or null when the
 * header is absent or not sane (non-numeric, negative, unparsable date).
 * Accepts delta-seconds (the form the API sends) and HTTP-dates.
 */
export function parseRetryAfterMs(value, { nowMs = Date.now(), capMs = RETRY_AFTER_CAP_MS } = {}) {
  if (value === null || value === undefined) return null;
  const raw = String(value).trim();
  if (raw === "") return null;
  let ms;
  if (/^\d+(\.\d+)?$/.test(raw)) {
    ms = Number(raw) * 1000;
  } else {
    const at = Date.parse(raw);
    if (Number.isNaN(at)) return null;
    ms = at - nowMs;
  }
  if (!Number.isFinite(ms) || ms < 0) return null;
  return Math.min(ms, capMs);
}

/**
 * Keep only the newest `max` turns for the model context. If the window would
 * open on an assistant turn, drop the leading assistant turns so the request
 * starts with a user turn (the API requires that). Never drops the newest
 * turn, which is the inbound user message.
 */
export function capHistory(turns, max = MAX_HISTORY_TURNS) {
  if (!Array.isArray(turns) || turns.length === 0) return [];
  const window = turns.slice(-Math.max(1, max));
  const firstUser = window.findIndex((t) => t?.role === "user");
  return firstUser > 0 ? window.slice(firstUser) : window;
}

function modelError(message, { status = null, attempts, cause } = {}) {
  const err = new Error(message, cause ? { cause } : undefined);
  err.status   = status;
  err.attempts = attempts;
  return err;
}

async function readErrorDetail(resp) {
  try {
    if (typeof resp.text !== "function") return "";
    const body = await resp.text();
    try { const j = JSON.parse(body); if (j?.error?.message) return String(j.error.message).slice(0, 200); } catch {}
    return String(body ?? "").slice(0, 200);
  } catch { return ""; }
}

/**
 * callModel — one bounded, retried call to POST /v1/messages.
 *
 * Returns { text, model, attempts, status } where `text` is every text block
 * joined ("" when the response carries no text block).
 * Throws an Error with `.status` (HTTP status or null for network/timeout)
 * and `.attempts` after the last failed attempt, or immediately for a
 * non-retryable 4xx / malformed body. Logs one MODEL_CALL_RETRY line per retry.
 */
export async function callModel({
  apiKey, model, system, messages,
  maxTokens  = 512,
  fetchImpl  = fetch,
  timeoutMs  = DEFAULT_TIMEOUT_MS,
  retries    = DEFAULT_RETRIES,
  backoffMs  = DEFAULT_BACKOFF_MS,
  sleep      = defaultSleep,
  log        = defaultLog,
} = {}) {
  if (typeof apiKey !== "string" || apiKey === "") throw new Error("callModel: apiKey is required");
  if (typeof model !== "string" || model === "")   throw new Error("callModel: model is required");
  if (!Array.isArray(messages) || messages.length === 0) throw new Error("callModel: messages must be a non-empty array");
  if (typeof fetchImpl !== "function") throw new Error("callModel: fetchImpl must be a function");

  const maxAttempts = 1 + Math.max(0, Number.isInteger(retries) ? retries : DEFAULT_RETRIES);
  const backoff     = Array.isArray(backoffMs) && backoffMs.length ? backoffMs : DEFAULT_BACKOFF_MS;
  const body = JSON.stringify({
    model,
    max_tokens: maxTokens,
    ...(system !== undefined && system !== null ? { system } : {}),
    messages,
  });

  const delayFor = (attempt, retryAfterMs) =>
    retryAfterMs ?? backoff[Math.min(attempt - 1, backoff.length - 1)] ?? 0;

  const retry = async (attempt, { status, reason, retryAfterMs }) => {
    const delayMs = delayFor(attempt, retryAfterMs);
    log({ level: "WARN", event: "MODEL_CALL_RETRY", status, reason, attempt, next_attempt: attempt + 1, delay_ms: delayMs, model });
    await sleep(delayMs);
  };

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const last = attempt === maxAttempts;
    let resp;
    try {
      resp = await fetchImpl(ENDPOINT, {
        method: "POST",
        headers: {
          "content-type":      "application/json",
          "x-api-key":         apiKey,
          "anthropic-version": API_VERSION,
        },
        body,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const timedOut = isTimeoutError(err);
      const reason   = timedOut ? "timeout" : "network";
      if (!last) { await retry(attempt, { status: null, reason }); continue; }
      const what = timedOut ? `timeout after ${timeoutMs} ms` : `network error (${err?.message ?? String(err)})`;
      throw modelError(`Anthropic API ${what} after ${attempt} attempt(s)`, { status: null, attempts: attempt, cause: err });
    }

    const status = Number(resp?.status);
    if (resp?.ok) {
      let data;
      try {
        data = await resp.json();
      } catch (err) {
        throw modelError(`Anthropic API ${status}: malformed JSON body`, { status, attempts: attempt, cause: err });
      }
      const blocks = Array.isArray(data?.content) ? data.content : [];
      const text   = blocks.map((b) => (b?.type === "text" && typeof b.text === "string" ? b.text : "")).join("");
      return { text, model, attempts: attempt, status };
    }

    if (isRetryableStatus(status) && !last) {
      const retryAfterMs = parseRetryAfterMs(resp.headers?.get?.("retry-after"));
      await retry(attempt, { status, reason: `http_${status}`, retryAfterMs });
      continue;
    }

    const detail = await readErrorDetail(resp);
    const suffix = isRetryableStatus(status) ? ` after ${attempt} attempt(s)` : "";
    throw modelError(`Anthropic API ${status}${suffix}${detail ? `: ${detail}` : ""}`, { status, attempts: attempt });
  }
  throw modelError("Anthropic API: no attempt made", { status: null, attempts: 0 });
}
