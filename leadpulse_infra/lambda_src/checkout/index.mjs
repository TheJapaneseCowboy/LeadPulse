/**
 * CHECKOUT LAMBDA — creates Stripe Checkout session
 * ───────────────────────────────────────────────────────────────────────────
 */
import { SecretsManagerClient, GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";
import Stripe from "stripe";
import { randomUUID } from "crypto";                          // FIX 1 — import UUID generator

const smClient = new SecretsManagerClient({ region: process.env.REGION || "us-east-1" });

let stripeClient;
let appConfig;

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

export const handler = async (event) => {
  if (event.requestContext?.http?.method === "OPTIONS")
    return { statusCode: 200, body: "" };

  try {
    const body = JSON.parse(event.body);
    const plan = body.plan?.toLowerCase();   // "solo" | "team" | "brokerage"
    const user_name = body.user_name || '';
    const user_email = body.user_email;

    if (!PLAN_PRICE_KEYS[plan])
      return { statusCode: 400, body: JSON.stringify({ error: `Unknown plan: ${plan}` }) };

    const { stripeClient, appConfig } = await getResources();
    const priceId = appConfig[PLAN_PRICE_KEYS[plan]];

    if (!priceId)
      throw new Error(`Price ID not configured for plan: ${plan}`);

    // FIX 1 — generate a stable team_id for this new customer
    const teamId = `TEAM-${randomUUID().replace(/-/g, "").slice(0, 24)}`;

    const session = await stripeClient.checkout.sessions.create({
      payment_method_types: ["card"],
      line_items: [{ price: priceId, quantity: 1 }],
      mode: "subscription",
      // Env-correct redirects. prod injects NO base-url envs (lambda.tf), so the
      // ?? fallbacks resolve to the exact original prod literals → prod byte-identical.
      // dev gets APP_BASE_URL / MARKETING_BASE_URL pointing at app.dev / dev hosts.
      success_url: `${process.env.APP_BASE_URL       ?? "https://app.appointmentturn.com"}/dashboard?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url:  `${process.env.MARKETING_BASE_URL ?? "https://appointmentturn.com"}/pricing`,

      // FIX 2 — session-level metadata: readable inside checkout.session.completed
      metadata: {
        team_id: teamId,
        plan,
      },

      // FIX 3 — subscription_data.metadata: propagates to ALL future subscription
      //          events (subscription.updated, invoice.payment_failed, etc.).
      //          WITHOUT this, every downstream Stripe webhook loses the team_id.
      subscription_data: {
        metadata: {
          team_id: teamId,
          plan: plan,
          max_agents: String(PLAN_MAX_AGENTS[plan]),
        },
      },
    });

    return {
      statusCode: 200,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: session.url }),
    };

  } catch (err) {
    console.error("Checkout Error:", err.message);
    return { statusCode: 500, body: JSON.stringify({ error: err.message }) };
  }
};
