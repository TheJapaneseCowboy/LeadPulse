import { test } from "node:test";
import assert from "node:assert/strict";
import { computeMetrics } from "../lambda_src/dashboard/metrics.mjs";

test("zero data → all zeros (renders cleanly)", () => {
  assert.deepEqual(computeMetrics({}), {
    leads_received: 0, under_60s_rate: 0, active_conversations: 0, appointments_booked: 0, responded: 0,
  });
});

test("counts leads + appointments; active = PENDING only", () => {
  const m = computeMetrics({
    leads: [
      { phone: "+1a", created_at: "2026-01-01T00:00:00.000Z", routing_status: "PENDING" },
      { phone: "+1b", created_at: "2026-01-01T00:00:00.000Z", routing_status: "CLAIMED" },
    ],
    appts: [{}, {}, {}],
  });
  assert.equal(m.leads_received, 2);
  assert.equal(m.appointments_booked, 3);
  assert.equal(m.active_conversations, 1);
});

test("under-60s rate from first assistant turn vs lead created_at", () => {
  const created = "2026-01-01T00:00:00.000Z";
  const c = Date.parse(created);
  const m = computeMetrics({
    leads: [
      { phone: "+1fast", created_at: created },
      { phone: "+1slow", created_at: created },
      { phone: "+1none", created_at: created }, // never replied → excluded from rate
    ],
    convTurns: [
      { role: "assistant", SK: `+1fast#${c + 30_000}` },   // 30s → within
      { role: "user", SK: `+1fast#${c + 1_000}` },
      { role: "assistant", SK: `+1slow#${c + 120_000}` },  // 120s → not within
    ],
  });
  assert.equal(m.responded, 2);
  assert.equal(m.under_60s_rate, 50);
});

test("earliest assistant turn per phone wins", () => {
  const created = "2026-01-01T00:00:00.000Z";
  const c = Date.parse(created);
  const m = computeMetrics({
    leads: [{ phone: "+1x", created_at: created }],
    convTurns: [
      { role: "assistant", SK: `+1x#${c + 90_000}` },
      { role: "assistant", SK: `+1x#${c + 20_000}` }, // earliest = 20s → within
    ],
  });
  assert.equal(m.under_60s_rate, 100);
});
