/**
 * In-memory Stripe fake for handler-level tests (module.register() redirects
 * `stripe` here — see register_fakes.mjs). Only the surface the Lambdas use:
 *   checkout.sessions.create / retrieve, prices.retrieve, subscriptions.cancel.
 * Seed with `stripeFake.sessions.set(id, obj)` / `stripeFake.prices.set(id, obj)`;
 * every call is recorded in `stripeFake.calls`.
 */
export const stripeFake = {
  sessions: new Map(),
  prices:   new Map(),
  calls:    [],
  nextSessionId: 1,
};
export function resetStripe() {
  stripeFake.sessions.clear(); stripeFake.prices.clear(); stripeFake.calls = []; stripeFake.nextSessionId = 1;
}
class StripeError extends Error { constructor(msg, code = "resource_missing") { super(msg); this.code = code; this.type = "StripeInvalidRequestError"; } }

export default class Stripe {
  constructor(key, opts = {}) { this.key = key; this.opts = opts; stripeFake.calls.push({ op: "construct", livemode: /_live_/.test(String(key)) });
    const self = this;
    this.checkout = { sessions: {
      async create(params) {
        stripeFake.calls.push({ op: "sessions.create", params });
        const id = `cs_fake_${stripeFake.nextSessionId++}`;
        const s = { id, object: "checkout.session", url: `https://checkout.stripe.test/${id}`, payment_status: "unpaid", mode: params.mode, metadata: params.metadata ?? {}, ...params };
        stripeFake.sessions.set(id, s); return s;
      },
      async retrieve(id) {
        stripeFake.calls.push({ op: "sessions.retrieve", id });
        const s = stripeFake.sessions.get(id); if (!s) throw new StripeError(`No such checkout.session: '${id}'`); return s;
      },
    } };
    this.prices = { async retrieve(id) {
      stripeFake.calls.push({ op: "prices.retrieve", id });
      const p = stripeFake.prices.get(id); if (!p) throw new StripeError(`No such price: '${id}'`); return p;
    } };
    this.subscriptions = { async cancel(id) { stripeFake.calls.push({ op: "subscriptions.cancel", id }); return { id, status: "canceled" }; },
                           async update(id, params) { stripeFake.calls.push({ op: "subscriptions.update", id, params }); return { id, ...params }; } };
    this.webhooks = { constructEvent() { throw new Error("fake stripe: webhooks.constructEvent not implemented (handlers verify signatures themselves)"); } };
    void self;
  }
}
