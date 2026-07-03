/**
 * Pure metrics aggregation for the performance screen (KAN-21) — node builtins
 * only, unit-testable in CI and bundled with the dashboard handler.
 *
 * Four tenant-scoped tiles, computed from records the system already writes:
 *   - leads_received       : count of LEAD records
 *   - under_60s_rate       : % of replied-to leads whose first AI text landed
 *                            within 60s of the lead being received
 *   - active_conversations : leads still being worked (routing_status PENDING)
 *   - appointments_booked  : count of APPT records (0 until booking ships)
 *
 * Renders cleanly with zero data: every field defaults to 0.
 */

// CONV sort key is `${phone}#${epochMs}`. Pull the phone + ts back out.
function parseConvSK(sk) {
  const s = String(sk ?? "");
  const i = s.lastIndexOf("#");
  if (i < 0) return null;
  const phone = s.slice(0, i);
  const ts = Number(s.slice(i + 1));
  if (!phone || !Number.isFinite(ts)) return null;
  return { phone, ts };
}

export function computeMetrics({ leads = [], convTurns = [], appts = [], counters = {} } = {}) {
  // KAN-69: leads_received is a LIFETIME figure. Live rows only cover the
  // 180-day hot window, so prefer the persistent counter on TEAM METADATA
  // (incremented at ingest). max() covers teams that predate the counter:
  // never report less than what is visibly in the table.
  const leads_received = Math.max(Number(counters?.leads_received_total) || 0, leads.length);
  const appointments_booked = appts.length;

  // Earliest assistant-turn timestamp per phone.
  const firstAssistantTs = new Map();
  for (const t of convTurns) {
    if (t?.role !== "assistant") continue;
    const p = parseConvSK(t.SK);
    if (!p) continue;
    const prev = firstAssistantTs.get(p.phone);
    if (prev === undefined || p.ts < prev) firstAssistantTs.set(p.phone, p.ts);
  }

  // Under-60s response rate over leads that actually got a first reply.
  let responded = 0, within60 = 0;
  for (const lead of leads) {
    const phone = lead?.phone;
    const createdMs = Date.parse(lead?.created_at ?? "");
    const firstMs = phone ? firstAssistantTs.get(phone) : undefined;
    if (phone && Number.isFinite(createdMs) && firstMs !== undefined) {
      responded++;
      if (firstMs - createdMs <= 60_000) within60++;
    }
  }
  const under_60s_rate = responded ? Math.round((within60 / responded) * 100) : 0;

  // Still-in-flight conversations: leads the AI hasn't routed/closed yet.
  const active_conversations = leads.filter((l) => (l?.routing_status ?? "") === "PENDING").length;

  return { leads_received, under_60s_rate, active_conversations, appointments_booked, responded };
}
