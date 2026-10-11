import { test } from "node:test";
import assert from "node:assert/strict";
import {
  isGenuineInboundLead, normalizeFubPerson, dedupKey, matchedIntakeRule,
  toEpochSeconds, firstPhone, firstEmail, fullName,
} from "../lambda_src/fub_lead_worker/gate.mjs";
import {
  isFubTokenExpired, basicAuthHeader, buildRefreshForm, mergeRefreshedCreds, buildBearerHeaders,
} from "../lambda_src/fub_lead_worker/fub.mjs";

function decodeBasic(header) {
  return Buffer.from(header.replace(/^Basic /, ""), "base64").toString("utf8");
}

const CONNECT_S = 1_700_000_000;
const after = CONNECT_S + 10_000;
const before = CONNECT_S - 10_000;

function person(extra = {}) {
  return {
    id: 555,
    name: "Jane Buyer",
    source: "Zillow",
    tags: ["Inbound"],
    created: after * 1000, // epoch ms
    phones: [{ value: "+15125550123" }],
    emails: [{ value: "jane@example.com" }],
    ...extra,
  };
}

const ALLOW = { allowSources: ["zillow"], allowTags: [] };

// ── temporal gate ────────────────────────────────────────────────────────────
test("gate: rejects contacts created before connection (the database)", () => {
  const v = isGenuineInboundLead(person({ created: before * 1000 }), ALLOW, CONNECT_S);
  assert.deepEqual(v, { enroll: false, reason: "pre_connect" });
});

// ── exclude provenance ───────────────────────────────────────────────────────
test("gate: rejects imported/cold sources by default", () => {
  const v = isGenuineInboundLead(person({ source: "CSV Import" }), ALLOW, CONNECT_S);
  assert.equal(v.reason, "excluded_source");
});
test("gate: rejects an excluded tag", () => {
  const v = isGenuineInboundLead(person({ tags: ["DNC"] }), { ...ALLOW, excludeTags: ["dnc"] }, CONNECT_S);
  assert.equal(v.reason, "excluded_tag");
});

// ── allowlist (default-deny) ─────────────────────────────────────────────────
test("gate: default-deny when no allowlist configured", () => {
  const v = isGenuineInboundLead(person(), {}, CONNECT_S);
  assert.deepEqual(v, { enroll: false, reason: "no_rules_configured" });
});
test("gate: rejects a source not on the allowlist", () => {
  const v = isGenuineInboundLead(person({ source: "Facebook" }), ALLOW, CONNECT_S);
  assert.equal(v.reason, "not_allowlisted");
});
test("gate: enrolls a matching source", () => {
  assert.deepEqual(isGenuineInboundLead(person(), ALLOW, CONNECT_S), { enroll: true, reason: "ok" });
});
test("gate: enrolls a matching tag", () => {
  const v = isGenuineInboundLead(person({ source: "SomeIDX" }), { allowSources: [], allowTags: ["inbound"] }, CONNECT_S);
  assert.deepEqual(v, { enroll: true, reason: "ok" });
});
test("gate: rejects when allowlisted but unreachable (no phone)", () => {
  const v = isGenuineInboundLead(person({ phones: [] }), ALLOW, CONNECT_S);
  assert.equal(v.reason, "no_phone");
});
test("gate: no connect timestamp → temporal gate is skipped", () => {
  assert.equal(isGenuineInboundLead(person({ created: before * 1000 }), ALLOW, 0).enroll, true);
});

// ── matched rule (evidence only) ───────────────────────────────────────────
test("matchedIntakeRule: source match, case-insensitive, reported lowercased", () => {
  assert.deepEqual(matchedIntakeRule(person({ source: "ZILLOW" }), ALLOW), { kind: "source", value: "zillow" });
});
test("matchedIntakeRule: tag match when the source does not match", () => {
  const v = matchedIntakeRule(person({ source: "SomeIDX", tags: ["VIP", "Inbound"] }), { allowSources: ["zillow"], allowTags: ["inbound"] });
  assert.deepEqual(v, { kind: "tag", value: "inbound" });
});
test("matchedIntakeRule: source wins when both match", () => {
  const v = matchedIntakeRule(person({ tags: ["Inbound"] }), { allowSources: ["zillow"], allowTags: ["inbound"] });
  assert.equal(v.kind, "source");
});
test("matchedIntakeRule: null when nothing matches, when no rules, when person is empty", () => {
  assert.equal(matchedIntakeRule(person({ source: "Facebook" }), ALLOW), null);
  assert.equal(matchedIntakeRule(person(), {}), null);
  assert.equal(matchedIntakeRule(null, ALLOW), null);
  assert.equal(matchedIntakeRule({ tags: "not-a-list", source: "" }, { allowTags: ["x"] }), null);
});
test("matchedIntakeRule never widens the gate: a denied person can still report a null match", () => {
  const denied = person({ source: "CSV Import" });
  assert.equal(isGenuineInboundLead(denied, ALLOW, CONNECT_S).enroll, false);
  assert.equal(matchedIntakeRule(denied, ALLOW), null);
});

// ── helpers ──────────────────────────────────────────────────────────────────
test("toEpochSeconds: ISO, epoch-s, epoch-ms, null", () => {
  assert.equal(toEpochSeconds("2023-11-14T22:13:20.000Z"), 1700000000);
  assert.equal(toEpochSeconds(1700000000), 1700000000);
  assert.equal(toEpochSeconds(1700000000000), 1700000000);
  assert.equal(toEpochSeconds(null), null);
  assert.equal(toEpochSeconds(""), null);
});
test("firstPhone/firstEmail/fullName", () => {
  assert.equal(firstPhone(person()), "+15125550123");
  assert.equal(firstPhone({ phones: [] }), "");
  assert.equal(firstEmail(person()), "jane@example.com");
  assert.equal(fullName({ firstName: "A", lastName: "B" }), "A B");
  assert.equal(fullName({ name: "Whole Name" }), "Whole Name");
});
test("normalizeFubPerson: maps to the ingest lead shape", () => {
  const n = normalizeFubPerson(person(), "team-1");
  assert.equal(n.team_id, "team-1");
  assert.equal(n.lead_id, "LEAD#+15125550123");
  assert.equal(n.fub_person_id, "555");
  assert.equal(n.phone, "+15125550123");
  assert.equal(n.email, "jane@example.com");
  assert.equal(n.source, "Zillow");
  assert.equal(n.is_new_lead, true);
  assert.equal(n.opted_in, true);
});
test("dedupKey format", () => {
  assert.equal(dedupKey("team-1", "555"), "FUBDEDUP#team-1#555");
});

// ── fub.mjs token helpers ────────────────────────────────────────────────────
test("isFubTokenExpired: unknown expiry valid; expired; buffer", () => {
  assert.equal(isFubTokenExpired({}, 1000, 60), false);
  assert.equal(isFubTokenExpired({ expires_at: 2000 }, 1000, 60), false);
  assert.equal(isFubTokenExpired({ expires_at: 1000 }, 1500, 0), true);
  assert.equal(isFubTokenExpired({ expires_at: 1000 }, 950, 120), true);  // within buffer
  assert.equal(isFubTokenExpired({ expires_at: 1000 }, 800, 120), false); // before buffer window
});
test("basicAuthHeader encodes id:secret", () => {
  assert.equal(decodeBasic(basicAuthHeader("cid", "csec")), "cid:csec");
});
test("buildRefreshForm: refresh_token grant", () => {
  const p = new URLSearchParams(buildRefreshForm("RT"));
  assert.equal(p.get("grant_type"), "refresh_token");
  assert.equal(p.get("refresh_token"), "RT");
});
test("mergeRefreshedCreds: keeps prior refresh_token when omitted; sets expiry", () => {
  const c = mergeRefreshedCreds({ access_token: "A2", expires_in: 3600 }, { refresh_token: "R1", scope: "s" }, 1000);
  assert.equal(c.access_token, "A2");
  assert.equal(c.refresh_token, "R1");
  assert.equal(c.expires_at, 4600);
});
test("mergeRefreshedCreds: rotates refresh_token when a new one is returned", () => {
  const c = mergeRefreshedCreds({ access_token: "A2", refresh_token: "R2" }, { refresh_token: "R1" }, 1000);
  assert.equal(c.refresh_token, "R2");
  assert.equal("expires_at" in c, false);
});
test("buildBearerHeaders: Bearer + optional X-System", () => {
  const h1 = buildBearerHeaders({ accessToken: "AT" });
  assert.equal(h1.Authorization, "Bearer AT");
  assert.equal("X-System" in h1, false);
  const h2 = buildBearerHeaders({ accessToken: "AT", sysName: "AppointmentTurn", sysKey: "K" });
  assert.equal(h2["X-System"], "AppointmentTurn");
  assert.equal(h2["X-System-Key"], "K");
});
