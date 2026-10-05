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
 */

export const SIM_SMS_SID_PREFIX  = "SIM";
export const SIM_SMS_TTL_S       = 30 * 86_400;
export const FICTIONAL_E164_PREFIX = "+1500555";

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

/** Which path `sendSms` takes for this (team, to). Exported for tests + logging. */
export function smsRoute({ team, to } = {}) {
  if (isSimulatedTeam(team)) return "simulated";
  if (isFictionalNumber(to)) return "simulated_fictional";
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
 * missing capture is only a gap in the mock log.
 */
export function makeSmsSender({ sendReal, putSim, log = () => {} } = {}) {
  if (typeof sendReal !== "function") throw new Error("makeSmsSender: sendReal required");
  let seq = 0;
  return async function sendSms({ team, teamId, to, from, body, purpose = null } = {}) {
    const route = smsRoute({ team, to });
    if (route === "real") return sendReal({ to, from, body });

    const tid  = teamId ?? team?.team_id ?? "UNKNOWN";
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
