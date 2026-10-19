/**
 * Trial billing decisions (pure — node builtins only; tests/billing_trial.test.mjs).
 *
 * Policy (Karoly, 2026-10-19), identical for Solo, Team and Brokerage:
 *   1. Checkout puts a card on file and opens a PROVISIONAL Stripe trial of
 *      PROVISIONAL_TRIAL_DAYS (checkout/trial.mjs). Nothing is charged.
 *   2. Submitting the texting registration inside that period moves the trial
 *      end to at least now + SUBMIT_EXTENSION_DAYS (carrier review can take up
 *      to 7 days, plus the 7-day trial), so nobody is charged while waiting on
 *      the carriers.
 *   3. Registration approval ("live") starts the real trial: trial end becomes
 *      now + TRIAL_DAYS. First charge on that date, then monthly.
 *   4. A tenant that never submits is charged when the provisional period ends.
 *   5. If the first charge already ran before approval, no new trial is added.
 *
 * Reminder e-mails (card-network rule, Stripe docs: a reminder at least 7 days
 * before a trial ends; for a trial of 7 days or less, at trial start):
 *   - "nudge": NUDGE_AFTER_DAYS after purchase if the registration is not filed.
 *   - "charge_ahead": REMINDER_LEAD_DAYS before the stored trial end while the
 *     tenant is still provisional. Re-sent when the trial end moves.
 *   - The approval e-mail (dashboard/index.mjs registrationMail) carries the
 *     exact charge date for the 7-day trial, which satisfies the rule for it.
 *
 * Stripe side: one `POST /v1/subscriptions/{id}` with trial_end=<epoch s>.
 * Stripe accepts a later or an earlier timestamp on a trialing subscription.
 *
 * Constants duplicate checkout/trial.mjs and stripe_webhook/verify.mjs
 * (per-Lambda zips); the test drift-guards them.
 */
export const DAY_MS = 86_400_000;
export const TRIAL_DAYS = 7;
export const PROVISIONAL_TRIAL_DAYS = 20;
export const SUBMIT_EXTENSION_DAYS = 14;
export const REMINDER_LEAD_DAYS = 7;
export const NUDGE_AFTER_DAYS = 2;
export const BILLING_PROVISIONAL_GSI_PK = "BILLING#PROVISIONAL";
export const PHASES = Object.freeze({ PROVISIONAL: "provisional", TRIAL: "trial", PAID: "paid" });
/** Public list prices in USD, for the e-mails only (Stripe is the source of truth for the charge). */
export const PLAN_PRICES_USD = Object.freeze({ solo: 149, team: 497, brokerage: 1497 });

const num = (v) => (v === null || v === undefined || v === "" ? NaN : Number(v));

/** True while the stored trial end is in the future and the tenant has not been charged. */
export function isTrialing(team, nowMs = Date.now()) {
  const end = num(team?.trial_end);
  return Number.isFinite(end) && end > nowMs;
}

/**
 * Registration submitted. Returns the trial-end change to apply, if any.
 *   { update: true,  trial_end, reason: "extended" }
 *   { update: false, reason: "not_provisional" | "already_charged" | "later_already" }
 */
export function trialEndOnSubmit(team, nowMs = Date.now()) {
  const phase = team?.billing_phase ?? null;
  if (phase !== PHASES.PROVISIONAL) return { update: false, reason: "not_provisional" };
  if (!isTrialing(team, nowMs)) return { update: false, reason: "already_charged" };
  const candidate = nowMs + SUBMIT_EXTENSION_DAYS * DAY_MS;
  if (candidate <= num(team.trial_end)) return { update: false, reason: "later_already" };
  return { update: true, trial_end: candidate, reason: "extended" };
}

/**
 * Registration approved (live). Returns the change to apply.
 *   { update: true,  trial_end, phase: "trial", reason: "trial_started" }
 *   { update: false, phase: "paid",  reason: "already_charged" }  → mark paid, no new trial
 *   { update: false, phase, reason: "not_provisional" }           → nothing to do
 */
export function trialEndOnLive(team, nowMs = Date.now()) {
  const phase = team?.billing_phase ?? null;
  if (phase !== PHASES.PROVISIONAL) return { update: false, phase, reason: "not_provisional" };
  if (!isTrialing(team, nowMs)) return { update: false, phase: PHASES.PAID, reason: "already_charged" };
  return { update: true, trial_end: nowMs + TRIAL_DAYS * DAY_MS, phase: PHASES.TRIAL, reason: "trial_started" };
}

/** Provisional tenant whose trial end has passed: the first charge ran, leave the reminder set. */
export function provisionalExpired(team, nowMs = Date.now()) {
  return (team?.billing_phase ?? null) === PHASES.PROVISIONAL && Number.isFinite(num(team?.trial_end)) && !isTrialing(team, nowMs);
}

/** Form body for POST https://api.stripe.com/v1/subscriptions/{id} — moves the trial end. */
export function stripeTrialEndForm(trialEndMs) {
  const ms = num(trialEndMs);
  if (!Number.isFinite(ms) || ms <= 0) throw new Error("trialEndMs required");
  return new URLSearchParams({ trial_end: String(Math.floor(ms / 1000)), proration_behavior: "none" }).toString();
}

/**
 * UpdateItem params for a billing transition on TEAM METADATA. Leaving the
 * provisional phase removes the gsi1pk marker so the reminder pass stops
 * seeing the tenant; the condition keeps a lost race from resurrecting it.
 */
export function billingUpdateParams({ tableName, teamId, phase, trialEndMs = null, nowMs = Date.now() }) {
  if (!tableName || !teamId || !Object.values(PHASES).includes(phase)) throw new Error("tableName, teamId and a known phase required");
  const te = num(trialEndMs);
  const setTrial = Number.isFinite(te) && te > 0;
  const set = ["billing_phase = :p", "updated_at = :t", ...(setTrial ? ["trial_end = :te"] : [])];
  const leaving = phase !== PHASES.PROVISIONAL;
  return {
    TableName: tableName,
    Key: { PK: `TEAM#${teamId}`, SK: "METADATA" },
    UpdateExpression: `SET ${set.join(", ")}` + (leaving ? " REMOVE gsi1pk, gsi1sk" : ""),
    ConditionExpression: "attribute_exists(PK) AND billing_phase = :prov",
    ExpressionAttributeValues: { ":p": phase, ":t": nowMs, ":prov": PHASES.PROVISIONAL, ...(setTrial ? { ":te": te } : {}) },
  };
}

/** Registration counts as filed once it left the draft state (submitted, in review, live, rejected, error). */
export function registrationFiled(registration) {
  const status = registration?.status ?? null;
  return typeof status === "string" && status !== "" && status !== "draft";
}

/**
 * Which reminders are due now for one provisional tenant. Idempotent through
 * the stamps on METADATA: reminder_unfiled_at (sent once) and
 * reminder_charge_for (the trial_end the charge reminder was sent for; a moved
 * trial end re-arms it). Simulated / E2E tenants never get mail.
 * Returns [] when the tenant is not provisional or the trial already ended.
 */
export function remindersDue({ team, registration = null, nowMs = Date.now() } = {}) {
  if (!team || (team.billing_phase ?? null) !== PHASES.PROVISIONAL) return [];
  if (team.simulated === true || team.e2e === true) return [];
  if (!isTrialing(team, nowMs)) return [];
  const due = [];
  const created = num(team.created_at);
  if (!registrationFiled(registration) && Number.isFinite(created) && nowMs >= created + NUDGE_AFTER_DAYS * DAY_MS && !team.reminder_unfiled_at) {
    due.push({ kind: "nudge_unfiled" });
  }
  const end = num(team.trial_end);
  if (nowMs >= end - REMINDER_LEAD_DAYS * DAY_MS && num(team.reminder_charge_for) !== end) {
    due.push({ kind: "charge_ahead", trial_end: end });
  }
  return due;
}

/** UpdateItem params stamping a sent reminder (never clears the marker). */
export function reminderStampParams({ tableName, teamId, kind, trialEndMs = null, nowMs = Date.now() }) {
  if (!tableName || !teamId) throw new Error("tableName and teamId required");
  if (kind === "nudge_unfiled") {
    return { TableName: tableName, Key: { PK: `TEAM#${teamId}`, SK: "METADATA" }, UpdateExpression: "SET reminder_unfiled_at = :t, updated_at = :t", ConditionExpression: "attribute_exists(PK)", ExpressionAttributeValues: { ":t": nowMs } };
  }
  if (kind === "charge_ahead") {
    const te = num(trialEndMs);
    if (!Number.isFinite(te)) throw new Error("trialEndMs required for charge_ahead");
    return { TableName: tableName, Key: { PK: `TEAM#${teamId}`, SK: "METADATA" }, UpdateExpression: "SET reminder_charge_for = :te, reminder_charge_at = :t, updated_at = :t", ConditionExpression: "attribute_exists(PK)", ExpressionAttributeValues: { ":te": te, ":t": nowMs } };
  }
  throw new Error(`unknown reminder kind ${kind}`);
}

/** "October 19, 2026" in UTC — the date Stripe's invoice carries. */
export function formatChargeDate(ms) {
  const n = num(ms);
  if (!Number.isFinite(n)) return "the end of your trial";
  return new Date(n).toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" });
}

/** "$497" for a known plan, "your plan price" otherwise. */
export function priceLabel(plan) {
  const p = PLAN_PRICES_USD[String(plan ?? "").toLowerCase()];
  return p ? `$${p.toLocaleString("en-US")}` : "your plan price";
}

/**
 * Reminder e-mail bodies (plain text). Null when the tenant has no e-mail.
 * Every charge-related mail names the amount, the date, the monthly cadence
 * and how to cancel — the content the card networks require.
 */
export function billingMail({ kind, team, dashboardUrl = "https://app.appointmentturn.com/dashboard" } = {}) {
  const to = team?.broker_email;
  if (!to) return null;
  const first = String(team?.broker_name ?? "").split(" ")[0];
  const hi = `Hi${first ? " " + first : ""},`;
  const price = priceLabel(team?.plan);
  const when = formatChargeDate(team?.trial_end);
  const cancel = `You can cancel any time from your dashboard (${dashboardUrl}); cancelling before the charge date means you pay nothing.`;
  if (kind === "nudge_unfiled") {
    return { to, kind, subject: "Your free trial starts when your texting registration is approved",
      text: `${hi}\n\nThanks for signing up for AppointmentTurn. Your 7-day free trial has not started yet: it begins the day the carriers approve your business texting registration, and nothing is texted until then.\n\nSubmit the registration from your dashboard: ${dashboardUrl}\n\nIf no registration is submitted, your card on file is charged ${price} on ${when}, then ${price} monthly. ${cancel}` };
  }
  if (kind === "charge_ahead") {
    return { to, kind, subject: `Reminder: ${price} will be charged on ${when}`,
      text: `${hi}\n\nThis is the reminder we promised before your first charge. Your AppointmentTurn subscription will be charged ${price} on ${when}, then ${price} every month on that date, unless you cancel before then.\n\nYour business texting registration has not been approved yet, so your 7-day free trial has not started. Submitting it now moves your first charge to the end of that trial: ${dashboardUrl}\n\n${cancel}` };
  }
  if (kind === "trial_started") {
    return { to, kind, subject: `Your 7-day free trial has started — first charge ${when}`,
      text: `${hi}\n\nThe carriers approved your business texting registration, so your 7-day free trial starts now. Your card on file is charged ${price} on ${when}, then ${price} every month on that date. ${cancel}` };
  }
  return null;
}

/** Sentence appended to the registration-approved e-mails about billing. */
export function trialStartedSentence(team) {
  return `Your 7-day free trial starts now: your card is charged ${priceLabel(team?.plan)} on ${formatChargeDate(team?.trial_end)}, then monthly. Cancel any time from your dashboard.`;
}
