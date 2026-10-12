/**
 * SMS provider boundary — pure, dependency-free, byte-copied into every Lambda
 * that sends SMS (ai, routing, escalation, nurture, outbox_flush, onboarding,
 * missed_call; drift-guarded in tests/simulator_providers.test.mjs).
 *
 * Product code is identical in dev and prod. The ONLY thing that differs is
 * data: a tenant whose METADATA carries `simulated = true` (dev simulator)
 * never reaches a carrier. Its outbound texts are captured as DynamoDB rows
 * (TEAM#<id>#SIMSMS, 30-day TTL) that the simulator Lambda and the dashboard
 * read back. Two independent guards decide the simulated path:
 *   1. `team.simulated === true`              — the tenant flag (primary)
 *   2. the destination is a fictional number  — +1 500 555 xxxx (NANP fictional
 *      block the simulator uses for every mock lead and agent). Belt-and-braces:
 *      even a code path that forgot to pass `team` cannot text a real phone.
 *
 * Send-time tenant state (emergency stop). After the simulated guards and
 * before any carrier call, the tenant's METADATA decides whether a real send
 * is allowed at all:
 *   - `sending_paused === true`               — operator emergency stop
 *                                               (tooling_test_scripts/pause_sending.mjs)
 *   - `subscription_status` not in             — fail closed: missing/null/other
 *     ALLOWED_SUBSCRIPTION_STATES                states (canceled, past_due, ...)
 *                                               and a missing team all block
 * Either yields the `paused` route: sendSms logs SEND_PAUSED and returns a
 * non-sent result ({ sid: null, paused: true, status: "paused", reason })
 * WITHOUT throwing, so a sweep over many tenants is never aborted by one
 * paused tenant. The simulated routes win over `paused` on purpose: a
 * simulated tenant keeps capturing SIMSMS rows whatever its state, so the
 * mock view keeps working.
 *
 * KNOWN LIMIT: callers treat a resolved sendSms as "sent" (nurture advances
 * the drip step, outbox_flush deletes the SYS#OUTBOX item, ai/missed_call
 * persist the assistant turn). A message refused here is dropped, not queued:
 * un-pausing does not replay it. The SEND_PAUSED log is the record of what
 * was refused.
 */

export const SIM_SMS_SID_PREFIX  = "SIM";
export const SIM_SMS_TTL_S       = 30 * 86_400;
export const FICTIONAL_E164_PREFIX = "+1500555";
/**
 * The only subscription states a carrier send is allowed in. The product
 * writes exactly one live state, "active" (stripe_webhook/verify.mjs
 * buildTenantMetadataItem, scripts/onboard_tenant.sh, simulator/sim_tenant.mjs;
 * Stripe's "trialing" is stored as "active"). Adding a state is a commercial
 * decision made here, in one place.
 */
export const ALLOWED_SUBSCRIPTION_STATES = Object.freeze(["active"]);

/** True when the tenant's METADATA item marks it as a dev-simulator tenant. */
export function isSimulatedTeam(team) {
  return team?.simulated === true;
}

/** True for the NANP fictional block +1 500 555 0000–9999 (any formatting). */
export function isFictionalNumber(phone) {
  if (typeof phone !== "string") return false;
  const digits = phone.replace(/\D/g, "");
  const e164 = digits.length === 10 ? `+1${digits}` : `+${digits}`;
  return e164.startsWith(FICTIONAL_E164_PREFIX) && e164.length === 12;
}

/** Partition holding one simulated tenant's captured outbound SMS. */
export function simSmsPK(teamId) {
  return `TEAM#${teamId}#SIMSMS`;
}

/**
 * Captured outbound SMS row. SK sorts by send time (ISO) so the simulator can
 * read "everything since my last cursor" with a single Query.
 */
export function simSmsItem({ teamId, to, from, body, nowMs = Date.now(), seq = 0, purpose = null } = {}) {
  const iso = new Date(nowMs).toISOString();
  const sid = `${SIM_SMS_SID_PREFIX}${nowMs}${String(seq).padStart(3, "0")}`;
  return {
    PK: simSmsPK(teamId),
    SK: `${iso}#${to ?? ""}#${String(seq).padStart(3, "0")}`,
    team_id:    teamId,
    sid,
    direction:  "out",
    to:         to ?? null,
    from:       from ?? null,
    body:       body ?? "",
    purpose,                                   // "lead" | "agent" | "broker" | null (caller's hint)
    created_at: nowMs,
    sent_at:    iso,
    expires_at: Math.floor(nowMs / 1000) + SIM_SMS_TTL_S,
  };
}

/** True when an operator has flipped the tenant's emergency stop. */
export function isSendingPaused(team) {
  return team?.sending_paused === true;
}

/** True only when the tenant record carries a live subscription state (fail closed). */
export function isSubscriptionLive(team, allowed = ALLOWED_SUBSCRIPTION_STATES) {
  const s = team?.subscription_status;
  return typeof s === "string" && allowed.includes(s);
}

/**
 * Sender approval (A2P 10DLC). A tenant's OWN number may carry customer
 * traffic only once the tenant's registration is live: the dashboard poller
 * sets `a2p_status = "live"` and `messaging_service_sid` after the carriers
 * approve the brand + campaign and the number is attached (dashboard/index.mjs
 * attach_number). A platform campaign is not a substitute: as an ISV each
 * brokerage must be registered as its own brand. Platform → customer messages
 * (the onboarding welcome SMS) go out from the platform's own number, which is
 * NOT the tenant's number, so they are not subject to this gate.
 */
export function isSenderApproved(team) {
  return team?.a2p_status === "live" && typeof team?.messaging_service_sid === "string" && team.messaging_service_sid.length > 0
    && typeof team?.twilio_number === "string" && team.twilio_number.length > 0;
}

/**
 * Is this send customer traffic from the tenant's number? Anything sent from
 * a number other than the tenant's own (the platform number) is platform
 * traffic. A missing `from` is treated as tenant traffic — fail closed.
 */
export function isTenantSender(team, from) {
  if (!from) return true;
  return !team?.twilio_number || String(from) === String(team.twilio_number);
}

/**
 * Why a real send is blocked for this tenant, or null when it may send. The
 * operator flag wins over the subscription state so the log names the
 * deliberate stop when both apply; the sender-approval check comes last so an
 * unpaid tenant is reported as unpaid, not as unregistered.
 */
export function pauseReason(team, { from = null } = {}) {
  if (isSendingPaused(team)) return "sending_paused";
  if (!isSubscriptionLive(team)) return "subscription_inactive";
  if (isTenantSender(team, from) && !isSenderApproved(team)) return "sender_not_approved";
  return null;
}

/**
 * Which path `sendSms` takes for this (team, to, from). Exported for tests + logging.
 * Precedence: simulated (tenant flag, then fictional number) → paused → real.
 */
export function smsRoute({ team, to, from = null } = {}) {
  if (isSimulatedTeam(team)) return "simulated";
  if (isFictionalNumber(to)) return "simulated_fictional";
  if (pauseReason(team, { from })) return "paused";
  return "real";
}

/**
 * Build the sender used at every call site:
 *   const sendSms = makeSmsSender({ sendReal: (m) => client.messages.create(m), putSim, log });
 *   await sendSms({ team, teamId, to, from, body, purpose });
 *
 * `sendReal({ to, from, body })` is the Twilio call; `putSim(item)` persists the
 * captured row. putSim failures are logged and swallowed: a simulated tenant
 * must never fall through to a carrier because DynamoDB hiccupped, and a
 * missing capture is only a gap in the mock log. On the `paused` route neither
 * is called: the result is { sid: null, paused: true, status: "paused", reason }.
 */
export function makeSmsSender({ sendReal, putSim, log = () => {} } = {}) {
  if (typeof sendReal !== "function") throw new Error("makeSmsSender: sendReal required");
  let seq = 0;
  return async function sendSms({ team, teamId, to, from, body, purpose = null } = {}) {
    const route = smsRoute({ team, to, from });
    if (route === "real") return sendReal({ to, from, body });

    const tid  = teamId ?? team?.team_id ?? "UNKNOWN";
    if (route === "paused") {
      const reason = pauseReason(team, { from });
      log({
        level: "WARN", event: "SEND_PAUSED", teamId: tid, route, reason,
        subscription_status: team?.subscription_status ?? null,
        to_suffix: String(to ?? "").slice(-4), ts: Date.now(),
      });
      return { sid: null, paused: true, status: "paused", reason };
    }
    const item = simSmsItem({ teamId: tid, to, from, body, seq: seq++, purpose });
    try {
      if (typeof putSim === "function") await putSim(item);
    } catch (err) {
      log({ level: "WARN", event: "SIM_SMS_CAPTURE_FAIL", teamId: tid, error: err?.message, ts: Date.now() });
    }
    log({ level: "INFO", event: "SIM_SMS_CAPTURED", teamId: tid, route, to_suffix: String(to ?? "").slice(-4), sid: item.sid, ts: Date.now() });
    return { sid: item.sid, simulated: true, status: "simulated" };
  };
}
