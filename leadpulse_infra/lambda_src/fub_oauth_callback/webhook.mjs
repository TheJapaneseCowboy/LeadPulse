/**
 * Pure helpers for registering the per-tenant FUB webhook at connect time
 * (KAN-13) — node builtins only, unit-testable in CI, bundled with index.mjs.
 *
 * FUB webhooks are per-account: each tenant gets its own subscription, created
 * with that tenant's OAuth token, pointing at a per-tenant URL so the receiver
 * can derive teamId from the path.
 */

/** Strip the OAuth callback path off the redirect URI to get the API origin/base. */
export function apiBaseFromRedirect(redirectUri) {
  return String(redirectUri || "").replace(/\/v1\/crm\/fub\/oauth\/redirect.*$/, "");
}

/** Per-tenant webhook URL the receiver is wired to (POST /v1/webhook/fub/{teamId}). */
export function buildWebhookUrl(apiBase, teamId) {
  return `${String(apiBase).replace(/\/+$/, "")}/v1/webhook/fub/${encodeURIComponent(teamId)}`;
}

/** JSON body for POST /v1/webhooks. */
export function buildWebhookRegistration({ event = "peopleCreated", url }) {
  return JSON.stringify({ event, url });
}
