/**
 * 21-day history for a dev-simulator tenant — pure generator. Produces the
 * exact row shapes the product writes (LEAD as fub_lead_worker/enrollPerson,
 * CONV as ai, APPT as ai/appointment.mjs, AGENT/LPP as routing/escalation)
 * plus the SIM PERSON and TIMELINE rows, all with past timestamps, so the
 * dashboard shows weeks of use the moment the tenant is flagged. No model
 * calls: transcripts are templated per persona.
 */
import { makeRng } from "./rng.mjs";
import { buildSimPerson, backfillTranscript, SIM_BROKERAGE, PERSONA_BEHAVIOUR, simProfile } from "./personas.mjs";
import { backfillArrivals } from "./schedule.mjs";
import { buildAppointmentItem } from "./appointment.mjs";
import { simPersonItem, simTimelineItem } from "./sim_store.mjs";

const LEAD_TTL_S = 15_552_000;   // 180 days (fub_lead_worker)
const CONV_TTL_S = 15_552_000;

export function leadItemFromPerson({ teamId, person, createdMs }) {
  const iso = new Date(createdMs).toISOString();
  const phone = person.phones[0].value;
  return {
    PK: `TEAM#${teamId}#LEAD`,
    SK: `LEAD#${phone}`,
    lead_id: `LEAD#${phone}`,
    team_id: teamId,
    phone,
    name: person.name,
    email: person.emails[0]?.value ?? null,
    source: person.source,
    property_address: person._sim.property_address,
    price: person._sim.price,
    routing_status: "PENDING",
    fub_person_id: String(person.id),
    created_at: iso,
    updated_at: iso,
    gsi1pk: `TEAM#${teamId}#LEAD`,
    gsi1sk: iso,
    expires_at: Math.floor(createdMs / 1000) + LEAD_TTL_S,
    simulated: true,
  };
}

export function convItem({ teamId, phone, role, content, atMs }) {
  return {
    PK: `TEAM#${teamId}#CONV`,
    SK: `${phone}#${atMs}`,
    role, content, channel: "sms",
    expires_at: Math.floor(atMs / 1000) + CONV_TTL_S,
  };
}

export function lppEventItem({ teamId, agentId, delta, reason, leadId, atMs }) {
  return {
    PK: `TEAM#${teamId}#LPP`, SK: `${agentId}#${atMs}`,
    event_type: reason, delta, lead_id: leadId, ts: atMs,
    expires_at: Math.floor(atMs / 1000) + 63_072_000,
  };
}

/** Next weekday 10:00–16:00 local-ish slot after `fromMs`, 1–4 days out. */
export function pickShowingStart(fromMs, rng) {
  const d = new Date(fromMs + rng.int(1, 4) * 86_400_000);
  if (d.getUTCDay() === 0) d.setUTCDate(d.getUTCDate() + 1);
  if (d.getUTCDay() === 6) d.setUTCDate(d.getUTCDate() + 2);
  d.setUTCHours(rng.int(16, 22), rng.chance(0.5) ? 0 : 30, 0, 0);    // 10:00–16:30 Central
  return d.toISOString();
}

/**
 * Generate the full backfill. Returns plain item arrays; the handler batch-writes
 * them. `seqStart` is the first SIM person sequence number to use.
 */
export function generateBackfill({ teamId, nowMs = Date.now(), days = 21, seqStart = 1, aiName = "Sarah", brokerage = SIM_BROKERAGE, seed = null, profile = "team" } = {}) {
  const rng = makeRng(seed ?? `${teamId}:backfill`);
  const arrivals = backfillArrivals({ nowMs, days, rng });
  // Team: four agents claim, lose and steal (LPP events as routing/escalation
  // write them). Solo: the broker is the only claimer; the real SOLO_BROKER
  // path writes no LPP (escalation/solo.mjs timeoutDecision never penalizes),
  // so the Solo history carries none either.
  const shape = simProfile(profile);
  const CLAIMERS = shape.claimers;
  const solo = shape.profile === "solo";
  const leads = [], convs = [], appts = [], persons = [], timeline = [], lpp = [];
  const agentStats = Object.fromEntries(shape.rosterAgents.map((a) => [a.agent_id, { claims: 0, timeouts: 0, delta: 0 }]));
  const stat = (id) => agentStats[id];   // undefined for the Solo broker: no roster row to score
  let seq = seqStart, tseq = 0;

  for (const createdMs of arrivals) {
    const person = buildSimPerson({ seq, nowMs: createdMs, rng });
    const phone = person.phones[0].value;
    const leadId = `LEAD#${phone}`;
    const sim = person._sim;
    const lead = leadItemFromPerson({ teamId, person, createdMs });
    persons.push(simPersonItem({ teamId, person, nowMs: createdMs }));
    timeline.push(simTimelineItem({ teamId, url: "https://api.followupboss.com/v1/events", body: { source: `LeadPulse (${person.source})`, type: "Property Inquiry", person: { firstName: person.firstName, lastName: person.lastName, phones: person.phones }, note: "Simulated inbound inquiry" }, nowMs: createdMs, seq: tseq++ }));

    // Transcript: first AI text 8–45 s after creation, then persona pacing.
    const script = backfillTranscript(sim.type, { name: person.name, property: sim.property_address, aiName, brokerage });
    let t = createdMs + rng.int(8, 45) * 1000;
    const behaviour = PERSONA_BEHAVIOUR[sim.type];
    const turns = sim.silent ? 1 : script.length;
    for (let i = 0; i < turns; i++) {
      const turn = script[i];
      convs.push(convItem({ teamId, phone, role: turn.role, content: turn.content, atMs: t }));
      timeline.push(simTimelineItem({ teamId, url: "https://api.followupboss.com/v1/textMessages", body: { personId: person.id, message: turn.content, isIncoming: turn.role === "user", toNumber: turn.role === "user" ? "team" : phone, fromNumber: turn.role === "user" ? phone : "team", created: new Date(t).toISOString() }, nowMs: t, seq: tseq++ }));
      const [lo, hi] = behaviour.delayMin;
      t += (turn.role === "assistant" ? rng.int(lo, hi) * 60_000 : rng.int(20, 90) * 1000);
    }

    // Outcome: engaged leads get routed; 70 % claimed quickly, 20 % after a
    // timeout (LPP −1 for the first agent, +1 for the claimer), 10 % never.
    if (!sim.silent && turns >= 4) {
      lead.routing_dispatched_at = t;
      const first = rng.pick(CLAIMERS);
      const roll = rng.next();
      if (roll < 0.70) {
        Object.assign(lead, { routing_status: "CLAIMED", assigned_agent: first.agent_id, claimed_at: t + rng.int(20, 120) * 1000 });
        if (rng.chance(0.8)) lead.call_logged_at = lead.claimed_at + rng.int(60, 240) * 1000;
        if (!solo) lpp.push(lppEventItem({ teamId, agentId: first.agent_id, delta: 1, reason: "CLAIMED", leadId, atMs: lead.claimed_at }));
        if (stat(first.agent_id)) { stat(first.agent_id).claims++; stat(first.agent_id).delta += 1; }
      } else if (roll < 0.90) {
        // Team: the first agent lets the 3-minute timer lapse and a second one
        // claims on the steal link. Solo: the broker claims after the reminder
        // (escalation/solo.mjs renotify), no penalty, same lead, same claimer.
        const second = solo ? first : rng.pick(CLAIMERS.filter((a) => a.agent_id !== first.agent_id));
        if (!solo) lpp.push(lppEventItem({ teamId, agentId: first.agent_id, delta: -1, reason: "TIMEOUT", leadId, atMs: t + 180_000 }));
        if (stat(first.agent_id)) { stat(first.agent_id).timeouts++; stat(first.agent_id).delta -= 1; }
        Object.assign(lead, { routing_status: "CLAIMED", assigned_agent: second.agent_id, claimed_at: t + 180_000 + rng.int(20, 90) * 1000 });
        if (!solo) lpp.push(lppEventItem({ teamId, agentId: second.agent_id, delta: 1, reason: "CLAIMED", leadId, atMs: lead.claimed_at }));
        if (stat(second.agent_id)) { stat(second.agent_id).claims++; stat(second.agent_id).delta += 1; }
      } else {
        if (!solo) lpp.push(lppEventItem({ teamId, agentId: first.agent_id, delta: -1, reason: "TIMEOUT", leadId, atMs: t + 180_000 }));
        if (stat(first.agent_id)) { stat(first.agent_id).timeouts++; stat(first.agent_id).delta -= 1; }
      }
      // Bookings only for claimed leads whose persona books.
      if (lead.routing_status === "CLAIMED" && sim.books) {
        const agent = CLAIMERS.find((a) => a.agent_id === lead.assigned_agent);
        appts.push(buildAppointmentItem({
          teamId, leadId, phone, leadName: person.name,
          agentId: agent.agent_id, agentName: agent.name,
          startISO: pickShowingStart(t, rng), propertyAddress: sim.property_address,
          source: "ai_sms", nowMs: t,
        }));
      }
    }
    leads.push(lead);
    seq++;
  }

  return { leads, convs, appts, persons, timeline, lpp, agentStats, nextSeq: seq, leadCount: leads.length };
}
