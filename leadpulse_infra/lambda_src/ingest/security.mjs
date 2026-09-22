/**
 * Pure ingest security helpers (KAN-66) — node builtins only, unit-testable.
 *
 * Extracted from index.mjs so the security boundary (Security Spec §5) is
 * covered by tests/ingest.test.mjs without any AWS SDK imports:
 *   - per-team HMAC-SHA256 webhook signature validation
 *   - timestamp freshness (replay window)
 *   - nonce / lead-dedup key derivation
 *   - TCPA consent gate
 *   - inbound-reply opt-out decision (STOP / START / drop / enqueue)
 *
 * NOTE on verifyWebhookSignature: the previous inline version passed a
 * non-hex signature of the right string length into timingSafeEqual, which
 * threw (→ 500). This version returns false (→ 401), which is the correct
 * fail-closed behavior for a malformed signature.
 */
import crypto from "node:crypto";
import { isOptOut, isOptIn } from "./optout.mjs";

export const FRESHNESS_WINDOW_MS = 300_000; // 5-minute replay window

/** HMAC-SHA256 signature check, constant-time, fail-closed on malformed input. */
export function verifyWebhookSignature(body, sigHex, secret) {
  if (!secret || typeof sigHex !== "string" || !/^[0-9a-f]+$/i.test(sigHex)) return false;
  const expected = crypto.createHmac("sha256", secret).update(body ?? "").digest();
  const given = Buffer.from(sigHex, "hex");
  if (given.length !== expected.length) return false;
  return crypto.timingSafeEqual(given, expected);
}

/** Replay guard: payload timestamp must exist and be within the window. */
export function isFresh(timestampMs, nowMs = Date.now(), windowMs = FRESHNESS_WINDOW_MS) {
  return typeof timestampMs === "number" && nowMs - timestampMs <= windowMs;
}

/** TCPA hard gate: only a literal boolean true counts as consent. */
export function hasConsent(payload) {
  return payload?.opted_in === true;
}

/** Nonce dedup key — team-scoped so one team's nonce can't block another's. */
export function nonceKey(teamId, nonce) {
  return `NONCE#${teamId}#${nonce}`;
}

/** Lead dedup key — team-scoped hash of phone+email (48-hr TTL record). */
export function dedupKey(teamId, phone, email) {
  const hash = crypto.createHash("sha256")
    .update(`${teamId}:${phone}:${email ?? ""}`).digest("hex");
  return `DEDUP#${teamId}#${hash}`;
}

/**
 * Decision for an inbound Twilio reply (KAN-15 TCPA paths):
 *   "suppress"    — STOP-family keyword → write suppression marker, never engage
 *   "resubscribe" — START-family keyword while opted out → clear suppression
 *   "drop"        — still opted out, non-START message → silently drop
 *   "enqueue"     — normal reply → into the lead queue for the AI
 * START only means anything when the lead was opted out; otherwise words like
 * "yes" / "start looking at..." must reach the AI as a normal reply.
 */
export function replyAction(body, wasOptedOut) {
  if (isOptOut(body)) return "suppress";
  if (wasOptedOut) return isOptIn(body) ? "resubscribe" : "drop";
  return "enqueue";
}

/** Suppression marker the AI + outbox flush both honor. */
export function suppressionItem(teamId, phone, nowIso = new Date().toISOString()) {
  return { PK: `TEAM#${teamId}#OPTOUT`, SK: phone, opted_out_at: nowIso, channel: "sms" };
}

/**
 * Reply-path gate (launch hardening): an inbound SMS may only reach the AI when
 *   (a) the tenant's subscription is live ("active" — the same gate the signed
 *       ingest webhook applies), and
 *   (b) a LEAD row already exists for this phone on this tenant — i.e. the
 *       number came in through a consented intake path (signed webhook, FUB
 *       gate, or missed-call text-back) and has not aged out of the hot window.
 * Without (b) any stranger texting a tenant number got a Claude conversation
 * with no consent record and no LEAD; without (a) a canceled/past_due tenant
 * kept consuming Anthropic + Twilio on replies.
 * STOP/START handling runs BEFORE this gate so opt-outs are always honored.
 *   → { allow: true } | { allow: false, reason: "subscription_inactive" | "unknown_lead" }
 */
export function replyGate({ team, leadItem }) {
  if (team?.subscription_status !== "active") return { allow: false, reason: "subscription_inactive" };
  if (!leadItem) return { allow: false, reason: "unknown_lead" };
  return { allow: true };
}
