// Thin API helpers. `page.request` shares the browser context's cookie jar, so
// once the onboarding screen has set the at_session cookie every call here is
// authenticated exactly like the dashboard's own fetches.
import { env } from "./env.mjs";

export async function api(request, method, path, body) {
  const res = await request.fetch(`${env.api}${path}`, {
    method,
    headers: { "content-type": "application/json" },
    data: body === undefined ? undefined : JSON.stringify(body),
    failOnStatusCode: false,
  });
  let json = null;
  try { json = await res.json(); } catch { /* non-JSON body */ }
  return { status: res.status(), json };
}

/** Open a Team checkout flagged e2e (dev only → simulated tenant). */
export async function createE2ECheckout(request) {
  const r = await api(request, "POST", "/v1/checkout/session", { plan: "team", e2e: true });
  if (r.status === 503 && r.json?.error === "price_misconfigured") {
    throw new Error(`dev Stripe Team price is not a $497 monthly test price (reason: ${r.json.reason}). Fix the dev prices secret, then rerun.`);
  }
  if (r.status === 503 && r.json?.error === "checkout_paused") throw new Error("dev checkout is paused (checkout_paused=true in dev.tfvars)");
  if (r.status !== 200 || !r.json?.url) throw new Error(`checkout session failed: ${r.status} ${JSON.stringify(r.json)}`);
  return r.json.url;
}

/** Delete the test tenant (type-to-confirm route). Best effort; never throws. */
export async function deleteAccount(request) {
  try {
    const r = await api(request, "POST", "/v1/account/delete", { confirm: "delete" });
    return r.status;
  } catch { return null; }
}
