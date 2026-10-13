// Environment for the dev project. Every value is overridable; nothing secret
// has a default. Run id makes e-mails and names unique per run so a half-done
// run never collides with the next one.
import { randomBytes } from "node:crypto";

const runId = process.env.E2E_RUN_ID || `${new Date().toISOString().slice(0, 10).replace(/-/g, "")}-${randomBytes(3).toString("hex")}`;
const emailBase = process.env.E2E_EMAIL_BASE || "support+e2e@appointmentturn.com"; // plus-addressing lands in a mailbox we control
const [local, domain] = emailBase.split("@");

export const env = Object.freeze({
  runId,
  site: process.env.E2E_SITE || "https://dev.appointmentturn.com",
  app:  process.env.E2E_APP  || "https://app.dev.appointmentturn.com",
  api:  process.env.E2E_API  || "https://api.dev.appointmentturn.com",
  basicUser: process.env.E2E_BASIC_USER || "",
  basicPass: process.env.E2E_BASIC_PASS || "",
  // Identity of the test broker for this run.
  email:    `${local}-${runId}@${domain}`,
  name:     "E2E Broker",
  phone:    "+15005550142",            // NANP fictional block: never a real handset
  password: `E2e-${randomBytes(9).toString("base64url")}-Aa1`,  // meets the Cognito policy (12+, mixed)
  // Stripe TEST card (published by Stripe for test mode). Never a real card.
  card: Object.freeze({ number: "4242 4242 4242 4242", expiry: "12 / 34", cvc: "123", zip: "78610", name: "E2E Broker" }),
  // Fictional roster — phones in the +1 500 555 block, which the senders treat as simulated.
  agents: Object.freeze([
    { name: "Avery Agent", phone: "+15005550101", email: `${local}-${runId}-a1@${domain}` },
    { name: "Blake Agent", phone: "+15005550102", email: `${local}-${runId}-a2@${domain}` },
    { name: "Casey Agent", phone: "+15005550103", email: `${local}-${runId}-a3@${domain}` },
  ]),
  // Registration form: fictional business, fictional EIN (IRS test prefix), fictional address.
  business: Object.freeze({
    business_name: `E2E Realty Group ${runId}`, business_type: "llc", ein: "00-0000000",
    website_url: "https://example.com", license_number: "E2E-0000",
    street: "1189 Shadow Creek Blvd", city: "Buda", state: "TX", postal_code: "78610",
    rep_first_name: "E2E", rep_last_name: "Broker", rep_email: `${local}-${runId}@${domain}`, rep_phone: "+15005550142",
    rep_title: "Broker / Owner", rep_job_position: "CEO", signature_name: "E2E Broker",
  }),
});

export function requireDev() {
  if (!env.api || !env.app) throw new Error("E2E_API and E2E_APP are required for the dev project");
}
