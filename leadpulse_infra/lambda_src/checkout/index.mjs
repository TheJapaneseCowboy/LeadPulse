/**
 * CHECKOUT LAMBDA — creates Stripe Checkout session
 * ───────────────────────────────────────────────────────────────────────────
 */
import { SecretsManagerClient, GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";
import Stripe from "stripe";
import { randomUUID } from "crypto";                          // FIX 1 — import UUID generator
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";    // KAN-70 — founder slots
import { DynamoDBDocumentClient, GetCommand, PutCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import {                                                      // KAN-70 — pure/tested
  MAX_FOUNDERS, COUNTER_KEY, verifyFounderToken, normalizeEmail,
  founderRecordKey, grantRecordKey, reservationKey, reservationItem,
} from "./founders.mjs";
import { trialDaysFor } from "./trial.mjs";   // trial length per plan: single source of truth (TRIAL_DAYS drift-guarded vs billing_cleanup in tests)
import { validatePrice, keyIsLive } from "./pricing.mjs";   // purchase correctness: refuse to open a session on a wrong/inactive/wrong-mode price (pure, tested)
import { acquisitionFromBrowser, emitAnalytics } from "./analytics.mjs";   // GA4: campaign context into Stripe metadata; checkout_error (pure, tested, byte-identical copy)

// GA4 Measurement Protocol secret; missing → events skipped, checkout unaffected.
let _ga4 = null, _ga4Exp = 0;
async function ga4Secret() {
  if (Date.now() < _ga4Exp) return _ga4;
  try { _ga4 = JSON.parse((await smClient.send(new GetSecretValueCommand({ SecretId: process.env.SECRET_GA4 || "leadpulse/ga4/main" }))).SecretString || "{}"); }
  catch { _ga4 = null; }
  _ga4Exp = Date.now() + 300_000;
  return _ga4;
}

const smClient = new SecretsManagerClient({ region: process.env.REGION || "us-east-1" });
const ddb      = DynamoDBDocumentClient.from(new DynamoDBClient({}));

let stripeClient;
let appConfig;
let stripeKeyLive = null;   // livemode of the configured key; a price from the other mode is refused

async function getResources() {
  if (stripeClient && appConfig) return { stripeClient, appConfig };

  const [stripeSecretRes, configRes] = await Promise.all([
    smClient.send(new GetSecretValueCommand({ SecretId: process.env.SECRET_STRIPE })),
    // Env-scoped prices secret. prod injects nothing → falls back to the original
    // literal (zero-diff); dev injects leadpulse/dev/stripe/prices (test price IDs).
    smClient.send(new GetSecretValueCommand({ SecretId: process.env.SECRET_STRIPE_PRICES ?? "leadpulse/stripe/prices" })),
  ]);

  const stripeKey = JSON.parse(stripeSecretRes.SecretString).secret_key;
  stripeClient    = new Stripe(stripeKey, { apiVersion: "2023-10-16" });
  appConfig       = JSON.parse(configRes.SecretString);
  stripeKeyLive   = keyIsLive(stripeKey);

  return { stripeClient, appConfig };
}

// FIX 4 — clean plan → price_id mapping (no nested ternaries)
const PLAN_PRICE_KEYS = {
  solo:      "PRICE_SOLO",
  team:      "PRICE_TEAM",
  brokerage: "PRICE_BROKERAGE",
};

// Plan → max_agents ceiling (used by stripe_webhook when writing TEAM METADATA)
const PLAN_MAX_AGENTS = {
  solo:      1,
  team:      10,
  brokerage: 50,
};

// ── KAN-70: founder eligibility ───────────────────────────────────────────────
// Decides server-side whether this checkout gets the lifetime coupon.
// Returns { eligible: false } or { eligible: true, email, grantType, reserved }.
// Order: consumed-founder re-apply → manual grant → waitlist token + slot reserve.
// Fail-closed on any error: a broken founder path must never block a full-price sale.
let _jwtKey = null;
async function getJwtKey() {
  if (_jwtKey) return _jwtKey;
  const r = await smClient.send(new GetSecretValueCommand({ SecretId: process.env.SECRET_JWT }));
  _jwtKey = JSON.parse(r.SecretString).private_key;
  return _jwtKey;
}

async function founderEligibility({ founderToken, userEmail }, log) {
  const TABLE = process.env.TABLE_NAME;
  // Candidate email: signed token wins; plain body email is acceptable ONLY
  // because the session locks customer_email to it — a forged email produces a
  // checkout payable only under the real founder's email (non-transferable).
  let email = null, viaToken = false;
  if (founderToken) {
    const v = verifyFounderToken(founderToken, await getJwtKey());
    if (v) { email = v.email; viaToken = true; }
    else log("WARN", "FOUNDER_TOKEN_INVALID", {});
  }
  if (!email) email = normalizeEmail(userEmail);
  if (!email) return { eligible: false };

  // 1) Already a founder (canceled + resubscribing): lifetime survives.
  const prior = await ddb.send(new GetCommand({ TableName: TABLE, Key: founderRecordKey(email) }));
  if (prior.Item) return { eligible: true, email, grantType: prior.Item.founder_grant ?? "waitlist_first50", reapply: true };

  // 2) Manual grant — bypasses the 50-slot counter entirely.
  const grant = await ddb.send(new GetCommand({ TableName: TABLE, Key: grantRecordKey(email) }));
  if (grant.Item) return { eligible: true, email, grantType: "manual" };

  // 3) Waitlist first-50: requires the signed token, then a race-safe reserve.
  if (!viaToken) return { eligible: false };
  try {
    await ddb.send(new UpdateCommand({
      TableName: TABLE,
      Key: COUNTER_KEY,
      UpdateExpression: "ADD slots_taken :one",
      ConditionExpression: "attribute_not_exists(slots_taken) OR slots_taken < :max",
      ExpressionAttributeValues: { ":one": 1, ":max": MAX_FOUNDERS },
    }));
  } catch (err) {
    if (err.name === "ConditionalCheckFailedException") {
      log("INFO", "FOUNDER_SLOTS_FULL", { email });
      return { eligible: false };
    }
    throw err;
  }
  // Reservation record. If one already exists (re-click while a session is
  // open), undo our increment — that email's slot is already counted.
  try {
    await ddb.send(new PutCommand({
      TableName: TABLE,
      Item: reservationItem(email),
      ConditionExpression: "attribute_not_exists(PK)",
    }));
  } catch (err) {
    if (err.name !== "ConditionalCheckFailedException") throw err;
    await ddb.send(new UpdateCommand({
      TableName: TABLE, Key: COUNTER_KEY,
      UpdateExpression: "ADD slots_taken :minus",
      ExpressionAttributeValues: { ":minus": -1 },
    }));
  }
  return { eligible: true, email, grantType: "waitlist_first50", reserved: true };
}

export const handler = async (event) => {
  if (event.requestContext?.http?.method === "OPTIONS")
    return { statusCode: 200, body: "" };

  // ── Kill switch (var.checkout_paused → CHECKOUT_PAUSED): no NEW
  // subscriptions while the system is under test. Blocks every plan and
  // founders links alike, server-side — a cached or hand-crafted frontend
  // cannot bypass it. Flip the tfvar and redeploy to reopen.
  if (process.env.CHECKOUT_PAUSED === "true") {
    return { statusCode: 503, body: JSON.stringify({ error: "checkout_paused" }) };
  }

  // Structured log, declared BEFORE the price guard: the guard's error paths
  // (PRICE_LOOKUP_FAILED / PRICE_MISCONFIGURED) called `log` while it was still
  // declared further down in this scope, so every price failure became a 500
  // "Cannot access 'log' before initialization" instead of the 503 with its
  // reason (found on dev 2026-12-01; tests/checkout_handler.test.mjs).
  const log = (level, ev, data) => console.log(JSON.stringify({ level, event: ev, ...data, ts: Date.now() }));

  try {
    const body = JSON.parse(event.body);
    const plan = body.plan?.toLowerCase();   // "solo" | "team" | "brokerage"
    const user_name = body.user_name || '';
    const user_email = body.user_email;
    // Playwright E2E purchase (e2e/): a real Stripe TEST checkout that provisions a
    // SIMULATED tenant (stripe_webhook → verify.mjs isE2ESession). Refused in prod
    // here AND in the webhook, so the flag can never create a simulated prod tenant.
    const e2e = body.e2e === true && process.env.ENVIRONMENT !== "prod";
    // Consented analytics context from the browser (GA client id, campaign
    // touches). Validated to token shapes; empty when consent was declined.
    // An e2e purchase is a test tenant: analytics.mjs skips it (simulated).
    const acquisition = acquisitionFromBrowser(body.analytics);
    const analyticsTeam = { analytics: { client_id: acquisition.ga_client_id ?? null, session_id: acquisition.ga_session_id ?? null }, simulated: e2e };
    const checkoutError = (error_code) => emitAnalytics({ ddb: null, getSecret: ga4Secret, teamId: null, team: analyticsTeam, event: "checkout_error", params: { error_stage: "session_create", error_code, retryable: false, plan_id: plan } });

    if (!PLAN_PRICE_KEYS[plan])
      return { statusCode: 400, body: JSON.stringify({ error: `Unknown plan: ${plan}` }) };

    const { stripeClient, appConfig } = await getResources();
    const priceId = appConfig[PLAN_PRICE_KEYS[plan]];

    if (!priceId)
      throw new Error(`Price ID not configured for plan: ${plan}`);

    // ── Purchase correctness: the price behind the id must be exactly what the
    // site sells (active, monthly, USD, same mode as the key, and for plans in
    // EXPECTED_AMOUNTS the public amount — Team $497). Fail closed with 503
    // price_misconfigured BEFORE any session exists; nobody is charged a wrong
    // amount and refunded later. Verified against Stripe on every request so a
    // secret edit takes effect without a redeploy.
    let price;
    try { price = await stripeClient.prices.retrieve(priceId); }
    catch (err) {
      log("ERROR", "PRICE_LOOKUP_FAILED", { plan, error: err.message });
      await checkoutError("price_lookup_failed");
      return { statusCode: 503, body: JSON.stringify({ error: "price_misconfigured" }) };
    }
    const pv = validatePrice(price, plan, { livemode: stripeKeyLive });
    if (!pv.ok) {
      log("ERROR", "PRICE_MISCONFIGURED", { plan, reason: pv.reason, detail: pv.detail });
      await checkoutError("price_misconfigured");
      return { statusCode: 503, body: JSON.stringify({ error: "price_misconfigured", reason: pv.reason }) };
    }

    // FIX 1 — generate a stable team_id for this new customer
    const teamId = `TEAM-${randomUUID().replace(/-/g, "").slice(0, 24)}`;

    // ── KAN-70: server-side founder discount decision ────────────────────────
    // Fail-closed: any error in the founder path logs and falls back to full
    // price — it must never block a sale.
    let founder = { eligible: false };
    if (appConfig.COUPON_FOUNDER) {
      try {
        founder = await founderEligibility(
          { founderToken: body.founder_token, userEmail: user_email }, log);
      } catch (err) {
        log("ERROR", "FOUNDER_ELIGIBILITY_FAILED", { error: err.message });
        founder = { eligible: false };
      }
    } else if (body.founder_token) {
      log("ERROR", "FOUNDER_COUPON_NOT_CONFIGURED", {});
    }

    const session = await stripeClient.checkout.sessions.create({
      payment_method_types: ["card"],
      line_items: [{ price: priceId, quantity: 1 }],
      mode: "subscription",

      // KAN-70: founder sessions get the forever coupon, are locked to the
      // recipient's email (non-transferable), and expire in 60 min so an
      // abandoned checkout frees its reserved slot quickly.
      ...(founder.eligible ? {
        discounts:      [{ coupon: appConfig.COUPON_FOUNDER }],
        customer_email: founder.email,
        expires_at:     Math.floor(Date.now() / 1000) + 3_600,
      } : {}),
      // Env-correct redirects. prod injects NO base-url envs (lambda.tf), so the
      // ?? fallbacks resolve to the exact original prod literals → prod byte-identical.
      // dev gets APP_BASE_URL / MARKETING_BASE_URL pointing at app.dev / dev hosts.
      success_url: `${process.env.APP_BASE_URL       ?? "https://app.appointmentturn.com"}/dashboard?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url:  `${process.env.MARKETING_BASE_URL ?? "https://appointmentturn.com"}/pricing`,

      // FIX 2 — session-level metadata: readable inside checkout.session.completed
      metadata: {
        team_id: teamId,
        plan,
        ...(e2e ? { e2e: "true" } : {}),
        ...acquisition,   // ga_client_id, ga_session_id, utm_* (last touch), ft_* (first touch): campaign-level only
        // KAN-70: lets stripe_webhook consume/release the slot + stamp the team.
        ...(founder.eligible ? {
          founder_email: founder.email,
          founder_grant: founder.grantType,
        } : {}),
      },

      // FIX 3 — subscription_data.metadata: propagates to ALL future subscription
      //          events (subscription.updated, invoice.payment_failed, etc.).
      //          WITHOUT this, every downstream Stripe webhook loses the team_id.
      subscription_data: {
        // Every plan: card on file, PROVISIONAL trial (checkout/trial.mjs). The
        // real 7-day trial starts when the tenant's texting registration is
        // approved: the dashboard then moves Stripe's trial_end to approval + 7
        // days (dashboard/billing_trial.mjs). A tenant that never registers is
        // charged when the provisional period ends. Founders forever-coupon
        // stacks: the 50% discount applies from the first invoice.
        ...(trialDaysFor(plan) > 0 ? { trial_period_days: trialDaysFor(plan) } : {}),
        metadata: {
          team_id: teamId,
          plan: plan,
          max_agents: String(PLAN_MAX_AGENTS[plan]),
          ...(e2e ? { e2e: "true" } : {}),
        },
      },
    });

    // KAN-70: bind the reservation to THIS session so a later
    // checkout.session.expired event only releases its own reservation
    // (a re-click that opened a newer session overwrites session_id).
    if (founder.eligible && founder.reserved) {
      await ddb.send(new UpdateCommand({
        TableName: process.env.TABLE_NAME,
        Key: reservationKey(founder.email),
        UpdateExpression: "SET session_id = :s",
        ExpressionAttributeValues: { ":s": session.id },
      })).catch((e) => log("WARN", "FOUNDER_RESERVATION_BIND_FAILED", { error: e.message }));
      log("INFO", "FOUNDER_RESERVED", { email: founder.email, session: session.id });
    }

    return {
      statusCode: 200,
      headers: { "Content-Type": "application/json" },
      // amount/currency: the ACTUAL price behind the session, so the browser's
      // begin_checkout event never hardcodes a value.
      body: JSON.stringify({ url: session.url, founder: founder.eligible === true, plan, amount: price.unit_amount / 100, currency: String(price.currency).toUpperCase() }),
    };

  } catch (err) {
    console.error("Checkout Error:", err.message);
    return { statusCode: 500, body: JSON.stringify({ error: err.message }) };
  }
};
