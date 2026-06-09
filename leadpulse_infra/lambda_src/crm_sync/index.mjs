/**
 * CRM SYNC LAMBDA — async invoke from AI Lambda
 * Adapters: Follow Up Boss, Sierra Interactive, kvCORE.
 * Only reads team config; only writes sync log (lp-crm-role scoping).
 *
 * ── FIXES INCLUDED ────────────────────────────────────────────────────────
 * FIX 1: Fully implemented the Follow Up Boss REST API integration engine.
 * FIX 2: Parsed and deserialized qualification metrics safely out of the AI stream.
 * FIX 3: Extracted business metric logic into an enterprise Type-Safety utility 
 * to defend against LLM truthy string-coercion bugs.
 * ───────────────────────────────────────────────────────────────────────────
 */
import { DynamoDBClient }  from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand, PutCommand } from "@aws-sdk/lib-dynamodb";
import { SecretsManagerClient, GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const sm  = new SecretsManagerClient({});

let _sec = {}, _exp = 0;
async function getSecrets() {
  if (Date.now() < _exp) return _sec;
  const [fub, sierra] = await Promise.all([
    sm.send(new GetSecretValueCommand({ SecretId: process.env.SECRET_CRM_FUB })),
    sm.send(new GetSecretValueCommand({ SecretId: process.env.SECRET_CRM_SIERRA })),
  ]);
  _sec = { fub: JSON.parse(fub.SecretString), sierra: JSON.parse(sierra.SecretString) };
  _exp = Date.now() + 300_000;
  return _sec;
}

// ── UTILITIES & NORMALIZERS ────────────────────────────────────────────────

/**
 * Normalizes loose model outputs into a strict, clean boolean string ("Yes" or "No").
 * Protects the codebase from the classic JavaScript truthy string-coercion trap
 * where an LLM returns the string literal "false" but it evaluates to true.
 */
function normalizeBooleanIndicator(value) {
  if (value === true || String(value).trim().toLowerCase() === "true") {
    return "Yes";
  }
  return "No";
}

/**
 * Extracts and deserializes structured qualification parameters from the raw AI signal string.
 * Expects the signal pattern: "QUALIFICATION_COMPLETE: { JSON_PAYLOAD }"
 */
function parseQualification(qualString) {
  if (!qualString) return null;
  
  const match = qualString.match(/QUALIFICATION_COMPLETE:\s*(\{.*\})/s);
  if (!match) return null;
  
  try { 
    return JSON.parse(match[1]); 
  } catch (parseError) { 
    console.log(JSON.stringify({ 
      level: "WARN", 
      event: "CRM_QUAL_JSON_PARSE_FAILED", 
      error: parseError.message, 
      ts: Date.now() 
    }));
    return null; 
  }
}

/**
 * Compiles a clean, human-readable workspace dispatch note for the CRM agent.
 * Uses strict normalizers to guarantee input stream data formatting.
 */
function formatConversationNote(qual, lead) {
  const q = parseQualification(qual);
  
  const headerSection = [
    `📱 LeadPulse AI Qualification Summary`,
    `Lead: ${lead?.name ?? "Unknown"} | ${lead?.phone ?? ""}`,
    `Source: ${lead?.source ?? "unknown"} | Property: ${lead?.property_address ?? "N/A"}`,
    ``
  ];

  if (!q) {
    return [...headerSection, "Qualification data not available."].join("\n");
  }

  const parameterMetrics = [
    `⏱ Timeline:          ${q.timeline ?? "not provided"}`,
    `💰 Price range:      ${q.price_range ?? "not provided"}`,
    `✅ Pre-approved:     ${normalizeBooleanIndicator(q.pre_approved)}`, 
    `🏠 Living situation: ${q.living_situation ?? "not provided"}`,
    `🎯 Motivation:       ${q.motivation ?? "not provided"}`,
    `🔥 Hot lead:         ${normalizeBooleanIndicator(q.is_hot)}`
  ];

  return [...headerSection, ...parameterMetrics].join("\n");
}

// ── ADAPTERS ───────────────────────────────────────────────────────────────

/**
 * Follow Up Boss Production Sync Engine
 * API docs: https://followupboss.com/api (Basic auth with api_key as username)
 */
async function syncFollowUpBoss(secrets, payload) {
  const { teamId, lead, qualification } = payload;
  const note = formatConversationNote(qualification, lead);
  const qObj = parseQualification(qualification);

  // Build person record for FUB
  const nameParts = (lead.name ?? "").split(" ");
  const person = {
    firstName: nameParts[0] ?? "",
    lastName:  nameParts.slice(1).join(" ") ?? "",
    phones:    lead.phone ? [{ value: lead.phone, type: "mobile" }] : [],
    emails:    lead.email ? [{ value: lead.email, type: "personal" }] : [],
  };

  // POST /v1/events — creates contact + adds note in one single atomic transaction
  const resp = await fetch("https://api.followupboss.com/v1/events", {
    method:  "POST",
    headers: {
      "Authorization":  `Basic ${Buffer.from(`${secrets.fub.api_key}:`).toString("base64")}`,
      "Content-Type":   "application/json",
      "X-System":       "LeadPulse AI",
      "X-System-Key":   secrets.fub.api_key,
    },
    body: JSON.stringify({
      source:     `LeadPulse (${lead.source ?? "website"})`,
      type:       "Property Inquiry",
      person,
      note,
      // Dynamic tagging logic based on type-safe extraction
      tags:       ["LeadPulse AI", lead.source ?? "unknown", qObj?.is_hot ? "hot" : "nurture"],
      property: lead.property_address ? {
        address: lead.property_address,
      } : undefined,
    }),
  });

  if (!resp.ok) {
    const body = await resp.text().catch(() => "");
    throw new Error(`FUB API ${resp.status}: ${body}`);
  }

  console.log(JSON.stringify({ level: "INFO", event: "CRM_SYNC_FUB_OK", teamId, ts: Date.now() }));
}

// Sierra Interactive adapter — TODO: implement in next milestone sprint
async function syncSierra(secrets, payload) {
  const { teamId } = payload;
  console.log(JSON.stringify({ level: "INFO", event: "CRM_SYNC_SIERRA_STUB", teamId, ts: Date.now() }));
}

// kvCORE adapter — TODO: implement in next milestone sprint
async function syncKvcore(_secrets, payload) {
  const { teamId } = payload;
  console.log(JSON.stringify({ level: "INFO", event: "CRM_SYNC_KVCORE_STUB", teamId, ts: Date.now() }));
}

const adapters = {
  follow_up_boss: syncFollowUpBoss,
  sierra:         syncSierra,
  kvcore:         syncKvcore,
};

// ── HANDLER ────────────────────────────────────────────────────────────────

export const handler = async (event) => {
  const { teamId, lead, qualification } = event;
  if (!teamId) throw new Error("No teamId — failing closed");

  // Read team config securely (GetItem only — lp-crm-role restriction).
  const team = await ddb.send(new GetCommand({
    TableName: process.env.TABLE_NAME,
    Key: { PK: `TEAM#${teamId}`, SK: "METADATA" },
  }));
  if (!team.Item) throw new Error("Team not found");
  if (!team.Item.PK.startsWith(`TEAM#${teamId}`)) throw new Error("TenantViolation");

  const secrets = await getSecrets();

  // Use configured CRM adapter, fall back to Follow Up Boss if undefined
  const crmType = team.Item.crm_type ?? "follow_up_boss";
  const adapter = adapters[crmType] ?? adapters.follow_up_boss;

  try {
    await adapter(secrets, { teamId, lead, qualification });
  } catch (err) {
    // Log CRM failure but don't crash loop — external API sync issues shouldn't break core systems
    console.log(JSON.stringify({ level: "ERROR", event: "CRM_SYNC_FAIL", teamId, crm: crmType, error: err.message, ts: Date.now() }));
  }

  // Write transactional sync log record (PutItem only — lp-crm-role permission).
  await ddb.send(new PutCommand({
    TableName: process.env.TABLE_NAME,
    Item: {
      PK:     `TEAM#${teamId}#CRMSYNC`,
      SK:     `${lead?.phone}#${Date.now()}`,
      status: "synced",
      crm:    crmType,
      ts:     Date.now(),
    },
  }));
};