/**
 * Dev simulator (week 2 of the pilot build) — exists ONLY where the Terraform
 * variable `simulator_enabled` is true (dev). Product Lambdas are identical in
 * dev and prod; this function only produces DATA for simulated tenants —
 * the mock siblings TEAM#<id>-SIM brokers opt into from the dev dashboard
 * (SIMCONFIG rows, see sim_tenant.mjs) plus any ids in SIM_TEAM_IDS — through
 * the product's real entry points:
 *
 *   new lead      → signed FUB `peopleCreated` webhook → receiver → worker → AI
 *   lead reply    → Twilio-signed inbound SMS → ingest → AI
 *   agent claim   → the LEAD update the dashboard claim route performs
 *   takeover      → signed FUB `textMessagesCreated` webhook → worker → PAUSE
 *   resume        → the PAUSE delete + LEAD update the dashboard resume route performs
 *
 * Outbound SMS of a simulated tenant never reaches Twilio (sms_provider.mjs
 * captures it to TEAM#<id>#SIMSMS); this function reads those captures to
 * decide what the personas do next. FUB reads/writes resolve against
 * TEAM#<id>#SIM (sim_store.mjs). Every mock phone is +1 500 555 xxxx.
 *
 * Tick: EventBridge rate(15 minutes). State: TEAM#<id>#SIM / STATE.
 */
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand, PutCommand, UpdateCommand, QueryCommand, DeleteCommand, BatchWriteCommand } from "@aws-sdk/lib-dynamodb";
import { SecretsManagerClient, GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";
import { makeRng } from "./rng.mjs";
import { SIM_INTAKE_SOURCES, SIM_BROKERAGE, SIM_BROKER, PERSONA_BEHAVIOUR, buildSimPerson, fictionalTeamNumber, leadNameFromHandoffSms, simProfile } from "./personas.mjs";
import { leadsDueThisTick, replyDueMs } from "./schedule.mjs";
import { twilioInboundRequest, fubWebhookRequest } from "./signing.mjs";
import { generateBackfill } from "./backfill.mjs";
import { simPK, simPersonItem, simTextItem } from "./sim_store.mjs";
import { simSmsPK } from "./sms_provider.mjs";
import { SIMCONFIG_SK, SIMCONFIG_SOLO_SK, SIMCONFIG_GSI_PK, discoveredTenants, tickTeams, simTenantMetaFrom } from "./sim_tenant.mjs";

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}), { marshallOptions: { removeUndefinedValues: true } });
const sm  = new SecretsManagerClient({});

const TABLE        = process.env.TABLE_NAME;
const API_BASE     = (process.env.API_BASE_URL || "https://api.dev.appointmentturn.com").replace(/\/$/, "");
const TEAM_IDS     = (process.env.SIM_TEAM_IDS || "").split(",").map((s) => s.trim()).filter(Boolean);
const DAILY_LEADS  = Number(process.env.SIM_DAILY_LEADS || 3.5);
const BACKFILL_DAYS = Number(process.env.SIM_BACKFILL_DAYS || 21);
const MODEL        = process.env.ANTHROPIC_MODEL_QUALIFY || "claude-haiku-4-5-20251001";
const LOCK_S       = 240;
const REPLY_TTL_S  = 2 * 86_400;
const MAX_REPLIES_PER_TICK = 12;
const MAX_LEADS_PER_TICK   = 3;

const log = (level, event, extra = {}) => console.log(JSON.stringify({ level, event, ...extra, ts: Date.now() }));

let _secrets = null, _secretsExp = 0;
async function getSecrets() {
  if (_secrets && Date.now() < _secretsExp) return _secrets;
  const read = async (id) => JSON.parse((await sm.send(new GetSecretValueCommand({ SecretId: id }))).SecretString || "{}");
  const [twilio, fub, anthropic] = await Promise.all([
    read(process.env.SECRET_TWILIO), read(process.env.SECRET_CRM_FUB), read(process.env.SECRET_ANTHROPIC),
  ]);
  _secrets = { twilio, fub, anthropic };
  _secretsExp = Date.now() + 300_000;
  return _secrets;
}

// ── State ─────────────────────────────────────────────────────────────────────
const stateKey = (teamId) => ({ PK: simPK(teamId), SK: "STATE" });

async function loadState(teamId, nowMs) {
  const r = await ddb.send(new GetCommand({ TableName: TABLE, Key: stateKey(teamId) }));
  return r.Item ?? {
    ...stateKey(teamId), team_id: teamId, person_seq: 1, text_seq: 1, backfilled: false,
    sms_cursor: new Date(nowMs).toISOString(), turns: {}, claims: {}, takeovers: {}, resumes: {},
    created_at: nowMs,
  };
}

async function saveState(state, nowMs) {
  state.updated_at = nowMs;
  delete state.lock_until;
  await ddb.send(new PutCommand({ TableName: TABLE, Item: state }));
}

/** Per-tenant lock so an overlapping tick (retry, manual invoke) does not double-act. */
async function acquireLock(teamId, nowMs) {
  const nowS = Math.floor(nowMs / 1000);
  try {
    await ddb.send(new UpdateCommand({
      TableName: TABLE, Key: stateKey(teamId),
      UpdateExpression: "SET lock_until = :l",
      ConditionExpression: "attribute_not_exists(lock_until) OR lock_until < :now",
      ExpressionAttributeValues: { ":l": nowS + LOCK_S, ":now": nowS },
    }));
    return true;
  } catch (e) {
    if (e.name === "ConditionalCheckFailedException") return false;
    throw e;
  }
}

// ── Tenant setup (idempotent) ─────────────────────────────────────────────────
// `shape` = simProfile(profile): Team writes the four agents and keeps at least
// four seats; Solo writes NO agent rows, pins one seat and the plan, and gives
// the broker a fictional phone so routing takes its SOLO_BROKER path.
async function ensureTenant(team, teamId, nowMs, shape = simProfile("team")) {
  const sets = ["simulated = :t", "simulated_since = if_not_exists(simulated_since, :now)", "onboarding_complete = :t",
    "brokerage_name = if_not_exists(brokerage_name, :brokerage)", "broker_name = if_not_exists(broker_name, :broker)",
    "ai_persona_name = if_not_exists(ai_persona_name, :persona)", "updated_at = :now"];
  const values = { ":t": true, ":now": nowMs, ":brokerage": SIM_BROKERAGE, ":broker": SIM_BROKER.name, ":persona": "Sarah" };
  // FUB intake allowlist (gate.mjs default-deny): the mock sources must be approved.
  const have = Array.isArray(team.fub_intake_sources) ? team.fub_intake_sources.map((s) => String(s).toLowerCase()) : [];
  if (!SIM_INTAKE_SOURCES.every((s) => have.includes(s))) {
    sets.push("fub_intake_sources = :src");
    values[":src"] = Array.from(new Set([...have, ...SIM_INTAKE_SOURCES]));
  }
  if (shape.profile === "solo") {
    if (team.plan !== "solo") { sets.push("#plan = :plan"); values[":plan"] = "solo"; }
    if ((Number(team.max_agents) || 0) !== 1) { sets.push("max_agents = :max"); values[":max"] = 1; }
    if (team.broker_phone !== SIM_BROKER.phone_number) { sets.push("broker_phone = :bp"); values[":bp"] = SIM_BROKER.phone_number; }
    if (team.sim_profile !== "solo") { sets.push("sim_profile = :prof"); values[":prof"] = "solo"; }
  } else if ((Number(team.max_agents) || 0) < shape.maxAgents) { sets.push("max_agents = :max"); values[":max"] = shape.maxAgents; }
  // No purchased number (dev Twilio unfunded, or signup skipped provisioning):
  // give the tenant a fictional one so inbound replies route through ingest.
  if (!team.twilio_number) { sets.push("twilio_number = :num"); values[":num"] = fictionalTeamNumber(teamId); }
  await ddb.send(new UpdateCommand({
    TableName: TABLE, Key: { PK: `TEAM#${teamId}`, SK: "METADATA" },
    UpdateExpression: `SET ${sets.join(", ")}`, ExpressionAttributeValues: values,
    ...(values[":plan"] !== undefined ? { ExpressionAttributeNames: { "#plan": "plan" } } : {}),
  }));
  for (const a of shape.rosterAgents) {
    await ddb.send(new UpdateCommand({
      TableName: TABLE, Key: { PK: `TEAM#${teamId}`, SK: `AGENT#${a.agent_id}` },
      UpdateExpression: [
        "SET agent_id = :id, #n = :n, email = :e, phone_number = :p, fub_user_id = :f, fub_role = :r, #src = :s,",
        "#st = if_not_exists(#st, :active), lpp_score = if_not_exists(lpp_score, :base),",
        "created_at = if_not_exists(created_at, :now), updated_at = :now, simulated = :t",
      ].join(" "),
      ExpressionAttributeNames: { "#n": "name", "#st": "status", "#src": "source" },
      ExpressionAttributeValues: { ":id": a.agent_id, ":n": a.name, ":e": a.email, ":p": a.phone_number, ":f": a.fub_user_id, ":r": "Agent", ":s": "simulator", ":active": "ACTIVE", ":base": 5.0, ":now": nowMs, ":t": true },
    }));
  }
}

// ── Writes ────────────────────────────────────────────────────────────────────
async function batchPut(items) {
  for (let i = 0; i < items.length; i += 25) {
    let req = { [TABLE]: items.slice(i, i + 25).map((Item) => ({ PutRequest: { Item } })) };
    for (let attempt = 0; attempt < 6 && req[TABLE]?.length; attempt++) {
      const r = await ddb.send(new BatchWriteCommand({ RequestItems: req }));
      req = r.UnprocessedItems ?? {};
      if (req[TABLE]?.length) await new Promise((res) => setTimeout(res, 100 * (attempt + 1)));
    }
    if (req[TABLE]?.length) throw new Error(`batchPut: ${req[TABLE].length} unprocessed items`);
  }
}

const phoneIndexItem = (teamId, person, nowMs) => ({
  PK: simPK(teamId), SK: `PHONE#${person.phones[0].value}`,
  team_id: teamId, person_id: String(person.id), persona: person._sim, name: person.name,
  created_at: nowMs, expires_at: Math.floor(nowMs / 1000) + 90 * 86_400,
});

async function personByPhone(teamId, phone) {
  const r = await ddb.send(new GetCommand({ TableName: TABLE, Key: { PK: simPK(teamId), SK: `PHONE#${phone}` } }));
  return r.Item ?? null;
}

// ── Backfill (once per tenant) ────────────────────────────────────────────────
async function runBackfill(teamId, team, state, nowMs, shape = simProfile("team")) {
  const gen = generateBackfill({ teamId, nowMs, days: BACKFILL_DAYS, seqStart: state.person_seq, aiName: team.ai_persona_name ?? "Sarah", brokerage: team.brokerage_name ?? SIM_BROKERAGE, profile: shape.profile });
  const persons = gen.persons;
  const phoneRows = persons.map((p) => phoneIndexItem(teamId, p.resource, p.created_at));
  await batchPut([...persons, ...phoneRows, ...gen.leads, ...gen.convs, ...gen.appts, ...gen.lpp, ...gen.timeline]);
  await ddb.send(new UpdateCommand({
    TableName: TABLE, Key: { PK: `TEAM#${teamId}`, SK: "METADATA" },
    UpdateExpression: "ADD leads_received_total :n", ExpressionAttributeValues: { ":n": gen.leadCount },
  }));
  for (const [agentId, s] of Object.entries(gen.agentStats)) {
    if (!s.delta) continue;
    await ddb.send(new UpdateCommand({
      TableName: TABLE, Key: { PK: `TEAM#${teamId}`, SK: `AGENT#${agentId}` },
      UpdateExpression: "ADD lpp_score :d SET last_lpp_event = :t", ExpressionAttributeValues: { ":d": s.delta * 0.1, ":t": nowMs },
    }));
  }
  state.person_seq = gen.nextSeq;
  state.backfilled = true;
  state.backfilled_at = nowMs;
  log("INFO", "SIM_BACKFILL_DONE", { teamId, leads: gen.leadCount, convs: gen.convs.length, appts: gen.appts.length });
}

// ── New leads this tick → signed FUB peopleCreated webhook ────────────────────
async function spawnLeads(teamId, state, rng, nowMs, secrets) {
  const n = Math.min(MAX_LEADS_PER_TICK, leadsDueThisTick({ nowMs, dailyRate: DAILY_LEADS }, rng));
  for (let i = 0; i < n; i++) {
    const seq = state.person_seq++;
    const person = buildSimPerson({ seq, nowMs, rng });
    await ddb.send(new PutCommand({ TableName: TABLE, Item: simPersonItem({ teamId, person, nowMs }) }));
    await ddb.send(new PutCommand({ TableName: TABLE, Item: phoneIndexItem(teamId, person, nowMs) }));
    const req = fubWebhookRequest({ apiBaseUrl: API_BASE, systemKey: secrets.fub.x_system_key ?? secrets.fub.system_key, teamId, event: "peopleCreated", resourceIds: [person.id], nowMs });
    const resp = await fetch(req.url, { method: req.method, headers: req.headers, body: req.body });
    log(resp.ok ? "INFO" : "ERROR", "SIM_LEAD_CREATED", { teamId, personId: person.id, persona: person._sim.type, status: resp.status });
  }
  return n;
}

// ── Captured outbound SMS → persona reactions ─────────────────────────────────
async function processCapturedSms(teamId, team, state, rng, nowMs, shape = simProfile("team")) {
  const r = await ddb.send(new QueryCommand({
    TableName: TABLE, KeyConditionExpression: "PK = :pk AND SK > :c",
    ExpressionAttributeValues: { ":pk": simSmsPK(teamId), ":c": state.sms_cursor ?? "" }, Limit: 200,
  }));
  let scheduled = 0, claims = 0;
  for (const sms of r.Items ?? []) {
    state.sms_cursor = sms.SK;
    // Team: handoff texts reach the four agents. Solo: they reach the broker
    // (routing SOLO_BROKER), who is the only claimer; a text to an agent phone
    // on a Solo sibling is nobody's and is skipped.
    if (shape.claimerPhones.has(sms.to)) { claims += await reactToHandoff(teamId, state, sms, rng, nowMs, shape); continue; }
    if (sms.to === team.broker_phone) continue;                      // broker escalation texts: nobody to simulate
    const person = await personByPhone(teamId, sms.to);
    if (!person) continue;                                           // not one of ours (real number on a sim tenant: already not sent)
    const turnIndex = Number(state.turns?.[sms.to] ?? 0);
    const due = replyDueMs({ sentMs: sms.created_at ?? nowMs, behaviour: PERSONA_BEHAVIOUR[person.persona?.type], sim: person.persona, rng, turnIndex });
    if (!due) continue;
    const pending = await ddb.send(new QueryCommand({
      TableName: TABLE, KeyConditionExpression: "PK = :pk AND begins_with(SK, :p)", FilterExpression: "phone = :ph",
      ExpressionAttributeValues: { ":pk": simPK(teamId), ":p": "REPLY#", ":ph": sms.to },
    }));
    if (pending.Items?.length) continue;                             // one pending reply per lead
    await ddb.send(new PutCommand({
      TableName: TABLE,
      Item: { PK: simPK(teamId), SK: `REPLY#${new Date(due).toISOString()}#${sms.to}`, team_id: teamId, phone: sms.to, person_id: person.person_id, ai_text: sms.body, turn_index: turnIndex, due_at: due, expires_at: Math.floor(nowMs / 1000) + REPLY_TTL_S },
    }));
    scheduled++;
  }
  return { scheduled, claims };
}

/** A claim/steal SMS reached a mock agent: claim the lead the way the dashboard route does. */
async function reactToHandoff(teamId, state, sms, rng, nowMs, shape = simProfile("team")) {
  const name = leadNameFromHandoffSms(sms.body);
  if (!name) return 0;
  const agent = shape.claimers.find((a) => a.phone_number === sms.to);
  if (!agent) return 0;
  const q = await ddb.send(new QueryCommand({
    TableName: TABLE, KeyConditionExpression: "PK = :pk", FilterExpression: "#n = :n AND routing_status = :p",
    ExpressionAttributeNames: { "#n": "name" }, ExpressionAttributeValues: { ":pk": `TEAM#${teamId}#LEAD`, ":n": name, ":p": "PENDING" },
  }));
  const lead = (q.Items ?? []).sort((a, b) => (b.routing_dispatched_at ?? 0) - (a.routing_dispatched_at ?? 0))[0];
  if (!lead) return 0;
  const prior = state.claims?.[lead.SK];
  if (prior === "never") return 0;
  // 70 % claim at once; 20 % let the 3-minute timer lapse once (escalation blast,
  // LPP −1 for this agent) and claim on the steal link; 10 % nobody ever does.
  if (!prior) {
    const roll = rng.next();
    if (roll >= 0.90) { state.claims[lead.SK] = "never"; return 0; }
    if (roll >= 0.70) { state.claims[lead.SK] = "lapsed_once"; return 0; }
  }
  const claimedAt = nowMs + rng.int(15, 110) * 1000;
  try {
    await ddb.send(new UpdateCommand({
      TableName: TABLE, Key: { PK: lead.PK, SK: lead.SK },
      UpdateExpression: "SET routing_status = :s, assigned_agent = :a, claimed_at = :t" + (rng.chance(0.8) ? ", call_logged_at = :c" : ""),
      ConditionExpression: "routing_status = :pending",
      ExpressionAttributeValues: { ":s": "CLAIMED", ":a": agent.agent_id, ":t": claimedAt, ":pending": "PENDING", ":c": claimedAt + rng.int(45, 240) * 1000 },
    }));
  } catch (e) {
    if (e.name !== "ConditionalCheckFailedException") throw e;
    return 0;
  }
  state.claims[lead.SK] = "claimed";
  log("INFO", "SIM_LEAD_CLAIMED", { teamId, leadId: lead.SK, agentId: agent.agent_id });
  const persona = await personByPhone(teamId, lead.phone);
  if (persona?.persona?.takeover && !state.takeovers[lead.SK]) {
    state.takeovers[lead.SK] = { due_at: nowMs + rng.int(5, 40) * 60_000, agent_id: agent.agent_id, phone: lead.phone, person_id: persona.person_id, done: false };
  }
  return 1;
}

// ── Due persona replies → Twilio-signed inbound ───────────────────────────────
async function deliverDueReplies(teamId, team, state, rng, nowMs, secrets) {
  const r = await ddb.send(new QueryCommand({
    TableName: TABLE, KeyConditionExpression: "PK = :pk AND SK BETWEEN :a AND :b",
    ExpressionAttributeValues: { ":pk": simPK(teamId), ":a": "REPLY#", ":b": `REPLY#${new Date(nowMs).toISOString()}#~` }, Limit: MAX_REPLIES_PER_TICK,
  }));
  let sent = 0;
  for (const rep of r.Items ?? []) {
    const person = await personByPhone(teamId, rep.phone);
    const history = await conversation(teamId, rep.phone);
    const text = await personaReply({ person, history, rng, secrets, teamName: team.brokerage_name ?? SIM_BROKERAGE });
    const req = twilioInboundRequest({ apiBaseUrl: API_BASE, authToken: secrets.twilio.authToken, from: rep.phone, to: team.twilio_number, body: text, nowMs });
    const resp = await fetch(req.url, { method: req.method, headers: req.headers, body: req.body });
    log(resp.ok ? "INFO" : "ERROR", "SIM_LEAD_REPLIED", { teamId, phone_suffix: rep.phone.slice(-4), turn: rep.turn_index, status: resp.status, chars: text.length });
    if (!resp.ok) continue;                                          // left in place: next tick retries
    await ddb.send(new DeleteCommand({ TableName: TABLE, Key: { PK: rep.PK, SK: rep.SK } }));
    state.turns[rep.phone] = Number(rep.turn_index) + 1;
    sent++;
  }
  return sent;
}

async function conversation(teamId, phone) {
  const r = await ddb.send(new QueryCommand({
    TableName: TABLE, KeyConditionExpression: "PK = :pk AND begins_with(SK, :sk)",
    ExpressionAttributeValues: { ":pk": `TEAM#${teamId}#CONV`, ":sk": `${phone}#` },
  }));
  return (r.Items ?? []).map((m) => ({ role: m.role, content: m.content }));
}

const FALLBACK = {
  buyer_warm: ["Yes, that works for me.", "Sounds good, we are pre-approved and ready.", "Thursday afternoon is great.", "Can you send me the address?"],
  buyer_cold: ["Just looking for now.", "Maybe next year.", "Not sure yet.", "Ok thanks."],
  seller_curious: ["Mostly curious what it would sell for.", "Probably spring.", "What do you charge?", "A quick call is fine."],
  renter: ["I am looking to rent, not buy.", "Budget is around 1800.", "Near downtown ideally.", "Ok thanks anyway."],
  price_sensitive: ["What is the HOA?", "Are they flexible on price?", "Rates worry me honestly.", "Maybe, what time?"],
};

/** The lead's next text: Claude in persona, templated fallback on any failure. */
async function personaReply({ person, history, rng, secrets, teamName }) {
  const type = person?.persona?.type ?? "buyer_cold";
  const b = PERSONA_BEHAVIOUR[type];
  if (rng.chance(0.02)) return "STOP";                                // real opt-out traffic, 2 %
  const turns = history.map((m) => ({ role: m.role === "assistant" ? "user" : "assistant", content: m.content })); // the AI speaks, the persona answers
  if (!turns.length || turns[turns.length - 1].role !== "user") turns.push({ role: "user", content: "(the assistant's last text)" });
  const system = [
    `You are role-playing a real estate lead texting with an AI assistant from ${teamName}. ${b.brief}`,
    `Your property of interest: ${person?.persona?.property_address ?? "a listing"}.`,
    person?.persona?.books ? "If the assistant offers specific showing times, pick one explicitly in this reply." : "Do not commit to a specific showing time.",
    "Reply with ONE text message as this person would: under 160 characters, plain text, no quotation marks, no stage directions, no sign-off, texting register.",
  ].join(" ");
  try {
    const resp = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": secrets.anthropic.api_key, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: MODEL, max_tokens: 120, system, messages: turns.slice(-12) }),
    });
    if (!resp.ok) throw new Error(`Anthropic ${resp.status}`);
    const data = await resp.json();
    const text = (data.content ?? []).map((c) => (c.type === "text" ? c.text : "")).join("").trim().replace(/^["']|["']$/g, "");
    if (text) return text.slice(0, 300);
  } catch (e) {
    log("WARN", "SIM_PERSONA_MODEL_FAIL", { error: e.message });
  }
  return rng.pick(FALLBACK[type] ?? FALLBACK.buyer_cold);
}

// ── Takeovers (agent texts from FUB) and resumes ──────────────────────────────
async function runTakeovers(teamId, team, state, rng, nowMs, secrets, shape = simProfile("team")) {
  let fired = 0, resumed = 0;
  for (const [leadId, t] of Object.entries(state.takeovers ?? {})) {
    if (!t.done && t.due_at <= nowMs) {
      const agent = shape.claimers.find((a) => a.agent_id === t.agent_id) ?? shape.claimers[0];
      const text = { id: 7_000_000 + state.text_seq++, personId: Number(t.person_id), userId: Number(agent.fub_user_id), isIncoming: false,
        fromNumber: agent.phone_number, toNumber: t.phone, message: `Hi, this is ${agent.name.split(" ")[0]} with ${team.brokerage_name ?? SIM_BROKERAGE} — taking over from here. When is a good time to talk?`, created: new Date(nowMs).toISOString(), status: "Sent" };
      await ddb.send(new PutCommand({ TableName: TABLE, Item: simTextItem({ teamId, text, nowMs }) }));
      const req = fubWebhookRequest({ apiBaseUrl: API_BASE, systemKey: secrets.fub.x_system_key ?? secrets.fub.system_key, teamId, event: "textMessagesCreated", resourceIds: [text.id], nowMs });
      const resp = await fetch(req.url, { method: req.method, headers: req.headers, body: req.body });
      log(resp.ok ? "INFO" : "ERROR", "SIM_TAKEOVER_FIRED", { teamId, leadId, agentId: agent.agent_id, status: resp.status });
      if (!resp.ok) continue;
      t.done = true; t.fired_at = nowMs;
      // Most agents hand the thread back within a day; some leave the AI off (closed in FUB).
      if (rng.chance(0.8)) state.resumes[leadId] = { due_at: nowMs + rng.int(18, 30) * 3_600_000, phone: t.phone };
      fired++;
    }
  }
  for (const [leadId, rsm] of Object.entries(state.resumes ?? {})) {
    if (rsm.due_at > nowMs) continue;
    await ddb.send(new DeleteCommand({ TableName: TABLE, Key: { PK: `TEAM#${teamId}#PAUSE`, SK: rsm.phone } }));
    await ddb.send(new UpdateCommand({
      TableName: TABLE, Key: { PK: `TEAM#${teamId}#LEAD`, SK: leadId },
      UpdateExpression: "SET ai_paused = :f, ai_resumed_at = :n, updated_at = :n REMOVE ai_paused_reason",
      ConditionExpression: "attribute_exists(PK)", ExpressionAttributeValues: { ":f": false, ":n": new Date(nowMs).toISOString() },
    })).catch(() => {});
    delete state.resumes[leadId];
    log("INFO", "SIM_LEAD_RESUMED", { teamId, leadId });
    resumed++;
  }
  return { fired, resumed };
}

// ── Mock sibling tenants (dashboard real/mock switch) ─────────────────────────
// Opted-in brokers: TEAM#<id>/SIMCONFIG rows carry gsi1pk = SIMCONFIG, so one
// Query on lead-status-index lists them (no Scan permission, no tfvars edit).
async function discoverSiblings() {
  const rows = [];
  let ExclusiveStartKey;
  do {
    const r = await ddb.send(new QueryCommand({
      TableName: TABLE, IndexName: "lead-status-index",
      KeyConditionExpression: "gsi1pk = :pk", ExpressionAttributeValues: { ":pk": SIMCONFIG_GSI_PK },
      ExclusiveStartKey,
    }));
    rows.push(...(r.Items ?? []));
    ExclusiveStartKey = r.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return discoveredTenants(rows);
}

// Create TEAM#<id>-SIM once from the real tenant's profile. The sibling is an
// ordinary tenant (simulated:true) — every product Lambda treats it as such.
async function ensureSibling(realTeamId, simTeamId, nowMs, profile = "team") {
  const existing = await ddb.send(new GetCommand({ TableName: TABLE, Key: { PK: `TEAM#${simTeamId}`, SK: "METADATA" } }));
  if (existing.Item) return false;
  const real = (await ddb.send(new GetCommand({ TableName: TABLE, Key: { PK: `TEAM#${realTeamId}`, SK: "METADATA" } }))).Item ?? { team_id: realTeamId };
  await ddb.send(new PutCommand({
    TableName: TABLE, Item: simTenantMetaFrom(real, simTeamId, nowMs, { profile }),
    ConditionExpression: "attribute_not_exists(PK)",
  })).catch((e) => { if (e.name !== "ConditionalCheckFailedException") throw e; });
  log("INFO", "SIM_SIBLING_CREATED", { realTeamId, simTeamId, profile });
  return true;
}

// Tell the real tenant's opt-in row the sibling has data (dashboard shows "ready").
async function markSiblingReady(realTeamId, simTeamId, nowMs, profile = "team") {
  await ddb.send(new UpdateCommand({
    TableName: TABLE, Key: { PK: `TEAM#${realTeamId}`, SK: profile === "solo" ? SIMCONFIG_SOLO_SK : SIMCONFIG_SK },
    UpdateExpression: "SET ready_at = if_not_exists(ready_at, :now), sim_team_id = :sim, updated_at = :now",
    ConditionExpression: "attribute_exists(PK)",
    ExpressionAttributeValues: { ":now": nowMs, ":sim": simTeamId },
  })).catch((e) => log("WARN", "SIM_READY_MARK_FAIL", { realTeamId, error: e.message }));
}

// ── Tick ──────────────────────────────────────────────────────────────────────
async function runTeam(teamId, nowMs, realTeamId = null, profile = "team") {
  const shape = simProfile(profile);
  if (realTeamId) await ensureSibling(realTeamId, teamId, nowMs, shape.profile);
  const teamRes = await ddb.send(new GetCommand({ TableName: TABLE, Key: { PK: `TEAM#${teamId}`, SK: "METADATA" } }));
  if (!teamRes.Item) { log("WARN", "SIM_TEAM_NOT_FOUND", { teamId }); return { teamId, skipped: "not_found" }; }
  if (!(await acquireLock(teamId, nowMs))) { log("INFO", "SIM_TICK_LOCKED", { teamId }); return { teamId, skipped: "locked" }; }
  const state = await loadState(teamId, nowMs);
  const rng = makeRng(`${teamId}:${Math.floor(nowMs / 60_000)}`);
  const secrets = await getSecrets();
  try {
    await ensureTenant(teamRes.Item, teamId, nowMs, shape);
    const team = (await ddb.send(new GetCommand({ TableName: TABLE, Key: { PK: `TEAM#${teamId}`, SK: "METADATA" } }))).Item;
    if (!state.backfilled) {
      await runBackfill(teamId, team, state, nowMs, shape);
      if (realTeamId) await markSiblingReady(realTeamId, teamId, nowMs, shape.profile);
    }
    const leads = await spawnLeads(teamId, state, rng, nowMs, secrets);
    const captured = await processCapturedSms(teamId, team, state, rng, nowMs, shape);
    const replies = await deliverDueReplies(teamId, team, state, rng, nowMs, secrets);
    const takeovers = await runTakeovers(teamId, team, state, rng, nowMs, secrets, shape);
    const summary = { teamId, profile: shape.profile, leads, ...captured, replies, ...takeovers };
    log("INFO", "SIM_TICK", summary);
    return summary;
  } finally {
    await saveState(state, nowMs);
  }
}

export const handler = async (event = {}) => {
  const nowMs = Date.now();
  let discovered = [];
  try { discovered = await discoverSiblings(); }
  catch (err) { log("ERROR", "SIM_DISCOVER_FAIL", { error: err.message }); }
  const teams = tickTeams({ discovered, envIds: TEAM_IDS, requested: Array.isArray(event.teamIds) ? event.teamIds : null });
  if (!teams.length) { log("WARN", "SIM_NO_TEAMS", { hint: "opt in from the dev dashboard (Mock switch) or set SIM_TEAM_IDS (tfvars simulated_team_ids)" }); return { teams: 0 }; }
  const results = [];
  for (const { teamId, realTeamId, profile } of teams) {
    try { results.push(await runTeam(teamId, nowMs, realTeamId, profile)); }
    catch (err) { log("ERROR", "SIM_TEAM_FAIL", { teamId, error: err.message, stack: err.stack?.split("\n").slice(0, 3).join(" | ") }); results.push({ teamId, error: err.message }); }
  }
  return { teams: teams.length, results };
};
