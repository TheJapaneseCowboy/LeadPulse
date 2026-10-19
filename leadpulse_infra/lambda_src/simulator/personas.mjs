/**
 * Dev-simulator personas — pure. Mock agents, mock leads (as Follow Up Boss
 * people), their behaviour parameters and templated transcripts for backfill.
 * Every phone is in the NANP fictional block +1 500 555 xxxx, which the SMS
 * provider boundary refuses to send to even if a tenant flag were ever wrong.
 */

export const FICTIONAL_PREFIX = "+1500555";
export const SIM_SOURCES = ["Zillow", "Realtor.com", "Website", "Facebook"];
export const SIM_INTAKE_SOURCES = SIM_SOURCES.map((s) => s.toLowerCase());   // fub_intake_sources allowlist
export const SIM_BROKERAGE = "Northbridge Realty Group";

/** Four roster agents: fub-9001..9004, phones 0001..0004. */
export const SIM_AGENTS = Object.freeze([
  { agent_id: "fub-9001", fub_user_id: "9001", name: "Maya Thompson",  email: "maya@northbridge.example",  phone_number: `${FICTIONAL_PREFIX}0001` },
  { agent_id: "fub-9002", fub_user_id: "9002", name: "Derek Alvarez",  email: "derek@northbridge.example", phone_number: `${FICTIONAL_PREFIX}0002` },
  { agent_id: "fub-9003", fub_user_id: "9003", name: "Priya Natarajan", email: "priya@northbridge.example", phone_number: `${FICTIONAL_PREFIX}0003` },
  { agent_id: "fub-9004", fub_user_id: "9004", name: "Sam Okafor",     email: "sam@northbridge.example",   phone_number: `${FICTIONAL_PREFIX}0004` },
]);
export const SIM_AGENT_PHONES = new Set(SIM_AGENTS.map((a) => a.phone_number));

const FIRST = ["Jordan","Taylor","Avery","Morgan","Casey","Riley","Quinn","Reese","Elena","Marcus","Nadia","Theo","Lucia","Owen","Imani","Felix","Harper","Dante","Sienna","Caleb","Rosa","Ezra","Leah","Victor","Noor","Gavin","Mila","Andre","Chloe","Rafael"];
const LAST  = ["Bennett","Castillo","Nguyen","Okoro","Lindqvist","Patel","Moreau","Kowalski","Haddad","Sato","Fitzgerald","Dubois","Mensah","Reyes","Novak","Brennan","Iyer","Larsen","Vargas","Chen"];
const STREETS = ["Maple Ave","Oakridge Dr","Harbor View Ln","Cedar Ct","Willow Bend","Summit Rd","Lakeshore Blvd","Juniper Way","Prairie St","Birchwood Pl"];
const CITIES = ["Plano","Frisco","Round Rock","Cedar Park","Pflugerville","Georgetown","McKinney","Allen"];

export const PERSONA_TYPES = Object.freeze({
  BUYER_WARM:      "buyer_warm",
  BUYER_COLD:      "buyer_cold",
  SELLER_CURIOUS:  "seller_curious",
  RENTER:          "renter",
  PRICE_SENSITIVE: "price_sensitive",
});

/**
 * Behaviour per persona: reply delay (minutes), probability of never replying,
 * probability of replying next day, max turns before going quiet, booking
 * acceptance when a slot is offered, and the system prompt the reply model uses.
 */
export const PERSONA_BEHAVIOUR = Object.freeze({
  buyer_warm:      { delayMin: [2, 12],  silent: 0.10, nextDay: 0.05, maxTurns: 9, books: 0.60,
    brief: "You are a motivated home buyer, pre-approved, moving in 60-90 days, friendly and responsive. You answer questions directly and will accept a showing time when one is offered." },
  buyer_cold:      { delayMin: [10, 40], silent: 0.35, nextDay: 0.15, maxTurns: 5, books: 0.15,
    brief: "You are casually browsing homes online, not in a hurry (6-12 months), a bit guarded, short answers, you dodge the pre-approval question at first." },
  seller_curious:  { delayMin: [5, 30],  silent: 0.25, nextDay: 0.10, maxTurns: 7, books: 0.35,
    brief: "You own a home and wonder what it is worth; you might sell next spring. You ask about fees and the market, and you may agree to a quick call or walkthrough." },
  renter:          { delayMin: [3, 20],  silent: 0.30, nextDay: 0.10, maxTurns: 4, books: 0.05,
    brief: "You are looking to rent, not buy, budget around $1,800/month, you need something within 2 months. You are polite but you say you are not buying." },
  price_sensitive: { delayMin: [4, 25],  silent: 0.20, nextDay: 0.10, maxTurns: 8, books: 0.30,
    brief: "You are a first-time buyer worried about rates and price. You keep asking about price, HOA and closing costs before committing to anything; you may book if reassured." },
});

export function personaWeights() {
  return [["buyer_warm", 30], ["buyer_cold", 25], ["seller_curious", 15], ["renter", 10], ["price_sensitive", 20]];
}

/**
 * The simulated tenant's texting number when it has none (no Twilio purchase in
 * dev): +1 500 555 0100–0999, derived from the team id. Inbound replies resolve
 * the tenant through the twilio-number-index GSI exactly as for a real number.
 * Never collides with agents (0001–0004) or leads (1000–9999).
 */
export function fictionalTeamNumber(teamId) {
  let h = 0;
  for (const ch of String(teamId)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return `${FICTIONAL_PREFIX}0${100 + (h % 900)}`;
}

/**
 * Lead name from a handoff SMS the product sends an agent: the routing claim
 * text ("🔔 Hot lead: NAME is interested in …"), the routing red-zone blast
 * ("🚨 Unclaimed lead — first to respond wins! NAME interested in …") and the
 * escalation failover ("⚡ Unclaimed lead! NAME is interested in …").
 * Returns null for anything else (booking notices, broker escalations).
 */
export function leadNameFromHandoffSms(body) {
  const m = /(?:Hot lead:|Unclaimed lead[^!]*!)\s*(.+?)\s+(?:is\s+)?interested in\b/u.exec(String(body ?? ""));
  const name = m?.[1]?.trim();
  return name && name !== "A lead" && name !== "New lead" ? name : null;
}

export function fictionalPhone(n) {
  const suffix = ((Number(n) % 9000) + 1000);        // 1000..9999 — agents own 0001..0004
  return `${FICTIONAL_PREFIX}${suffix}`;
}

/** Deterministic fake FUB person id: 7-digit, above anything a real tenant would see in dev. */
export function personIdFor(seq) {
  return 9_000_000 + Number(seq);
}

export function priceFor(type, rng) {
  if (type === "renter") return null;
  const band = rng.weighted([[[280, 360], 4], [[360, 480], 4], [[480, 650], 2], [[650, 900], 1]]);
  return rng.int(band[0], band[1]) * 1000;
}

/**
 * Build one mock lead: a FUB-shaped person (what GET /v1/people/{id} returns)
 * plus a `_sim` block the simulator uses to drive the persona. `_sim` never
 * reaches the product: gate.mjs reads only the FUB fields.
 */
export function buildSimPerson({ seq, nowMs, rng, type = null } = {}) {
  const t = type ?? rng.weighted(personaWeights());
  const first = rng.pick(FIRST), last = rng.pick(LAST);
  const source = rng.pick(SIM_SOURCES);
  const address = `${rng.int(100, 9800)} ${rng.pick(STREETS)}, ${rng.pick(CITIES)} TX`;
  const phone = fictionalPhone(seq);
  const id = personIdFor(seq);
  return {
    id,
    firstName: first,
    lastName:  `${last}`,
    name:      `${first} ${last}`,
    stage:     "Lead",
    source,
    sourceUrl: source === "Website" ? "https://northbridge.example/listing" : null,
    assignedUserId: null,
    tags:      ["simulated"],
    phones:    [{ value: phone, type: "mobile", isPrimary: 1 }],
    emails:    [{ value: `${first}.${last}.${seq}@example.com`.toLowerCase(), type: "personal", isPrimary: 1 }],
    addresses: [],
    created:   new Date(nowMs).toISOString(),
    updated:   new Date(nowMs).toISOString(),
    _sim: {
      type: t,
      property_address: address,
      price: priceFor(t, rng),
      silent:   rng.chance(PERSONA_BEHAVIOUR[t].silent),
      next_day: rng.chance(PERSONA_BEHAVIOUR[t].nextDay),
      books:    rng.chance(PERSONA_BEHAVIOUR[t].books),
      takeover: rng.chance(0.30),
      seq,
    },
  };
}

/** Templated backfill transcripts per persona: [lead, ai, lead, ai, ...] starting with the AI's first text. */
export function backfillTranscript(type, { name, property, aiName, brokerage }) {
  const first = (name ?? "there").split(" ")[0];
  const hi = `Hi ${first}, this is ${aiName} with ${brokerage}. Thanks for reaching out about ${property}. Are you looking to buy soon or just getting a feel for the market? Reply STOP to opt out.`;
  const T = {
    buyer_warm: [
      ["assistant", hi],
      ["user", "Hi! Pretty soon actually, we need to move by end of the year."],
      ["assistant", "That is a great timeline. Have you been pre-approved with a lender yet, and what price range are you hoping to stay in?"],
      ["user", "Yes, pre-approved up to 450k. Ideally 3 beds."],
      ["assistant", "Perfect. Would you like to see this one in person? I can set up a showing with one of our agents this week."],
      ["user", "Sure, Thursday afternoon works."],
      ["assistant", "Thursday it is. One of our agents will text you shortly to confirm the time. Talk soon!"],
    ],
    buyer_cold: [
      ["assistant", hi],
      ["user", "just looking for now"],
      ["assistant", "No problem at all. Is there a rough timeline you have in mind, even if it is a year out?"],
      ["user", "maybe next summer"],
      ["assistant", "Got it. I will send you a few similar listings now and then so you can watch the market. Sound good?"],
    ],
    seller_curious: [
      ["assistant", hi],
      ["user", "Actually I own a place nearby and was wondering what it might sell for."],
      ["assistant", "Happy to help with that. What is the address, and are you thinking of selling in the next few months or further out?"],
      ["user", "Probably spring. It's on Cedar Ct."],
      ["assistant", "Spring is a strong window. Would a quick 15 minute call with one of our listing agents this week work to walk through a valuation?"],
      ["user", "Ok, Wednesday morning is fine."],
    ],
    renter: [
      ["assistant", hi],
      ["user", "I'm actually looking to rent, not buy"],
      ["assistant", "Thanks for letting me know. We focus on sales, but I can pass your details to a rental specialist if that helps. What area and budget are you working with?"],
      ["user", "Around 1800, near downtown"],
    ],
    price_sensitive: [
      ["assistant", hi],
      ["user", "Interested but what's the HOA on this one? And are the sellers flexible on price?"],
      ["assistant", "Good questions. The HOA is modest for the area and I can have an agent pull recent comps so you know where the price sits. Have you spoken with a lender about rates yet?"],
      ["user", "Not yet, rates scare me a bit honestly."],
      ["assistant", "Totally fair. An agent can walk you through buy-down options with a lender partner. Want me to set up a short call?"],
      ["user", "Ok, maybe Friday."],
    ],
  };
  return (T[type] ?? T.buyer_cold).map(([role, content]) => ({ role, content }));
}

/**
 * The broker persona of a SOLO-profile sibling. Routing's SOLO_BROKER path
 * texts METADATA.broker_phone with the same claim SMS an agent gets; the
 * simulator reads that capture and claims as agent_id SOLO_BROKER, exactly
 * what the dashboard claim route writes for a broker (dashboard/claim.mjs).
 * Phone 0005: clear of agents (0001–0004), team numbers (0100–0999) and leads
 * (1000–9999). fub_user_id 9000 is the FUB owner account in takeover texts.
 */
export const SOLO_BROKER_AGENT_ID = "SOLO_BROKER";   // must match routing/handoff.mjs (sync enforced by test)
export const SIM_BROKER = Object.freeze({
  agent_id: SOLO_BROKER_AGENT_ID, fub_user_id: "9000", name: "Dana Whitfield",
  email: "dana@northbridge.example", phone_number: `${FICTIONAL_PREFIX}0005`,
});

/**
 * Who claims handoffs for a profile: the four roster agents (Team) or the
 * broker alone (Solo). `rosterAgents` is what the tick writes as AGENT# rows:
 * the Solo sibling keeps an EMPTY roster so routing takes its SOLO_BROKER path.
 */
export function simProfile(profile) {
  const solo = typeof profile === "string" && profile.trim().toLowerCase() === "solo";   // strings only, like mock_view normalizeProfile
  return solo
    ? { profile: "solo", plan: "solo", maxAgents: 1, rosterAgents: [], claimers: [SIM_BROKER], claimerPhones: new Set([SIM_BROKER.phone_number]) }
    : { profile: "team", plan: "team", maxAgents: SIM_AGENTS.length, rosterAgents: SIM_AGENTS, claimers: SIM_AGENTS, claimerPhones: SIM_AGENT_PHONES };
}
