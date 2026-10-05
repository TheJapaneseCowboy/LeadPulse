/**
 * GATE SAFETY MAP — which product lambdas the cold-start sweep may invoke.
 * ═══════════════════════════════════════════════════════════════════════════
 * THIS FILE IS A SECURITY CONTROL, reviewed and signed off by QA (change
 * proposal §5/P3). The sweep's ONLY purpose is detecting init-phase crashes
 * (missing dependency, bad import, broken zip) — the invoke payload is an
 * empty object that every listed handler rejects at validation BEFORE any
 * data access or side effect.
 *
 * INVOKABLE: HTTP-triggered handlers. A bare {} carries no route, no auth
 *   context, no team id — they return a handled 4xx/5xx JSON response and
 *   touch nothing. The sweep asserts only "the module loaded".
 * EXCLUDED: queue/stream/schedule consumers. A bare invoke could execute
 *   REAL work (nurture would run an actual sweep and send messages). They
 *   are covered instead by the dependency drift-guard unit test
 *   (tests/lambda_dependencies.test.mjs) and by their own error alarms.
 *
 * Pure node builtins only — unit-tested in leadpulse_infra/tests.
 */

export const INVOKABLE = Object.freeze([
  "authorizer", "cal_google_oauth", "checkout", "dashboard",
  "fub_api_key_store", "fub_api_setup", "fub_oauth_callback", "fub_oauth_init",
  "fub_webhook_receiver", "ingest", "missed_call", "onboarding",
  "presignup_link", "pretoken", "session_exchange", "stripe_webhook", "waitlist",
]);

export const EXCLUDED = Object.freeze({
  ai:              "SQS consumer — bare invoke would process a synthetic lead turn",
  archiver:        "DynamoDB stream consumer — bare invoke iterates records",
  billing_cleanup: "SQS + scheduled sweep — bare EventBridge-shaped invoke releases numbers",
  crm_sync:        "SQS consumer",
  escalation:      "SQS consumer",
  fub_lead_worker: "SQS consumer",
  nurture:         "scheduled sweep — bare invoke SENDS real nurture messages",
  outbox_flush:    "scheduled sweep — bare invoke flushes the outbox (real SMS)",
  routing:         "EventBridge decay job — bare invoke mutates LPP scores",
  ses_events:      "SNS consumer",
  session_logout:  "not a function — route alias",
  simulator:       "dev-only scheduled tick (count-gated by simulator_enabled) — bare invoke runs a simulator tick; absent in prod",
});

/** Fully-qualified function names for one environment. */
export function invokableFunctionNames(env) {
  if (env !== "dev" && env !== "prod") throw new Error(`unknown env: ${env}`);
  return INVOKABLE.map((f) => `leadpulse-${env}-${f}`);
}

/**
 * Classify one Lambda Invoke result. Init crashes surface as FunctionError
 * with an errorType/errorMessage naming the module system or runtime —
 * a handled JSON response (statusCode present) is a PASS regardless of code.
 */
export function classifyInvokeResult({ functionError, payload }) {
  if (!functionError) return { ok: true, kind: "handled" };
  const txt = `${payload?.errorType ?? ""} ${payload?.errorMessage ?? ""}`;
  const initSignatures = /ERR_MODULE_NOT_FOUND|Cannot find package|Cannot find module|Runtime\.ImportModuleError|Runtime\.Unknown|SyntaxError/i;
  if (initSignatures.test(txt)) return { ok: false, kind: "init_crash", detail: txt.slice(0, 300) };
  // Unhandled runtime error on a bare payload: not an init crash, but a
  // handler that explodes before validating input — flag it, it is a bug.
  return { ok: false, kind: "unhandled_error", detail: txt.slice(0, 300) };
}
