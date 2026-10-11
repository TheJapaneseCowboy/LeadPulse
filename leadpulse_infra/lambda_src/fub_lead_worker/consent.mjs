/**
 * Pure consent-record builder (KAN-25) — node builtins only, unit-testable.
 *
 * Shapes a record for the dedicated consent/compliance table. Captures WHO
 * (agent), WHEN (recorded_at), and WHICH lead source granted the right to reach
 * out, plus the consumer's consent basis and the agent's PEWC attestation.
 * Verbatim text / IP / URL are stored only when the source passes them through.
 * provider_source / intake_rule (FUB): the source string exactly as the provider
 * reported it and the allowlist rule it matched — evidence of WHY this lead was
 * enrolled, never a permission in itself (the gate decides enrollment).
 *
 *   PK = TEAM#<teamId>   SK = <phone>#<recordedMs>           (per-lead proof / export)
 *   agent_key  = TEAM#<teamId>#AGENT#<agentId>               (GSI: which agent, when)
 *   source_key = TEAM#<teamId>#SRC#<source-lowercased>       (GSI: which source, when)
 */
export function buildConsentRecord({
  teamId, agentId, leadId, phone, source, channel = "sms",
  basis = "inbound_inquiry", eventRef = null,
  verbatim = null, ip = null, url = null,
  providerSource = null, intakeRule = null,
  agentAttested = true, nowMs = Date.now(),
}) {
  const nowS = Math.floor(nowMs / 1000);
  const agent = agentId ?? teamId; // V1: the account is the agent
  const sourceLc = String(source ?? "unknown").trim().toLowerCase();
  const item = {
    PK: `TEAM#${teamId}`,
    SK: `${phone}#${nowMs}`,
    team_id: teamId,
    agent_id: agent,
    agent_key: `TEAM#${teamId}#AGENT#${agent}`,
    lead_id: leadId,
    phone,
    source: source ?? "unknown",
    source_key: `TEAM#${teamId}#SRC#${sourceLc}`,
    channel,
    consent_basis: basis,
    agent_attested: !!agentAttested,
    recorded_at: new Date(nowMs).toISOString(),
    recorded_ms: nowMs,
    expires_at: nowS + 157_680_000, // ~5 years
  };
  if (eventRef) item.inbound_event_ref = String(eventRef);
  if (verbatim) item.verbatim_consent = String(verbatim);
  if (ip) item.consent_ip = String(ip);
  if (url) item.consent_url = String(url);
  if (providerSource != null && String(providerSource).trim() !== "") item.provider_source = String(providerSource);
  if (intakeRule?.kind && intakeRule?.value) item.intake_rule = `${intakeRule.kind}:${intakeRule.value}`;
  return item;
}
