import { test } from "node:test";
import assert from "node:assert/strict";
import {
  normalizeBooleanIndicator, parseQualification, formatConversationNote,
  formatTranscript, TRANSCRIPT_MAX_CHARS,
  normalizeAppointment, buildWritebackNote,
  buildFubEventBody, buildFubAppointmentBody, extractFubPersonId,
  deriveIdempotencyKey, isRetryableSyncError,
} from "../lambda_src/crm_sync/writeback.mjs";

const QUAL = 'Great, thanks! \nQUALIFICATION_COMPLETE: {"timeline":"3 months","price_range":"400-500k","pre_approved":true,"living_situation":"renting","motivation":"growing family","is_hot":true}';
const LEAD = { name: "Jane Q Public", phone: "+15551234567", email: "j@x.com", source: "zillow", property_address: "12 Elm St" };

// ── normalizeBooleanIndicator ────────────────────────────────────────────────
test("normalizeBooleanIndicator: true-ish inputs → Yes", () => {
  assert.equal(normalizeBooleanIndicator(true), "Yes");
  assert.equal(normalizeBooleanIndicator("true"), "Yes");
  assert.equal(normalizeBooleanIndicator("  TRUE "), "Yes");
});
test("normalizeBooleanIndicator: everything else → No (incl. string 'false')", () => {
  assert.equal(normalizeBooleanIndicator(false), "No");
  assert.equal(normalizeBooleanIndicator("false"), "No");
  assert.equal(normalizeBooleanIndicator(undefined), "No");
  assert.equal(normalizeBooleanIndicator("yes"), "No"); // strict: only true/"true"
});

// ── parseQualification ───────────────────────────────────────────────────────
test("parseQualification: extracts JSON embedded in surrounding chat text", () => {
  const q = parseQualification(QUAL);
  assert.equal(q.timeline, "3 months");
  assert.equal(q.is_hot, true);
});
test("parseQualification: null/absent/malformed → null", () => {
  assert.equal(parseQualification(null), null);
  assert.equal(parseQualification("no signal here"), null);
  assert.equal(parseQualification("QUALIFICATION_COMPLETE: {not json}"), null);
});

// ── formatConversationNote ───────────────────────────────────────────────────
test("formatConversationNote: full summary with lead header", () => {
  const note = formatConversationNote(QUAL, LEAD);
  assert.match(note, /LeadPulse AI Qualification Summary/);
  assert.match(note, /Jane Q Public \| \+15551234567/);
  assert.match(note, /Timeline: {10}3 months/);
  assert.match(note, /Pre-approved: {5}Yes/);
  assert.match(note, /Hot lead: {9}Yes/);
});
test("formatConversationNote: unparseable qualification → graceful fallback", () => {
  const note = formatConversationNote("garbage", LEAD);
  assert.match(note, /Qualification data not available\./);
});

// ── formatTranscript ─────────────────────────────────────────────────────────
test("formatTranscript: empty / absent → empty string", () => {
  assert.equal(formatTranscript(undefined), "");
  assert.equal(formatTranscript([]), "");
  assert.equal(formatTranscript([{ role: "user", content: "   " }]), "");
});
test("formatTranscript: labels roles and preserves order", () => {
  const out = formatTranscript([
    { role: "user", content: "Hi, is 12 Elm still available?" },
    { role: "assistant", content: "It sure is! When would you like to see it?" },
    { role: "user", content: "This weekend" },
  ]);
  assert.equal(out.split("\n").length, 3);
  assert.match(out, /^Lead: Hi, is 12 Elm still available\?\nAI: It sure is!/);
  assert.match(out, /\nLead: This weekend$/);
});
test("formatTranscript: skips malformed turns, keeps valid ones", () => {
  const out = formatTranscript([
    null, { role: "user" }, { role: "assistant", content: 42 },
    { role: "user", content: "still here" },
  ]);
  assert.equal(out, "Lead: still here");
});
test("formatTranscript: unknown role falls back to the raw role label", () => {
  assert.equal(formatTranscript([{ role: "system", content: "x" }]), "system: x");
});
test("formatTranscript: caps size, drops OLDEST turns first, adds marker", () => {
  const turns = [];
  for (let i = 0; i < 200; i++) turns.push({ role: "user", content: `msg ${i} ${"x".repeat(100)}` });
  const out = formatTranscript(turns, { maxChars: 2000 });
  assert.ok(out.length <= 2000, `len ${out.length} > cap`);
  assert.match(out, /^\[… transcript truncated/);
  assert.match(out, /msg 199/);          // newest kept
  assert.doesNotMatch(out, /msg 0 /);    // oldest dropped
});
test("formatTranscript: default cap constant is exported and sane", () => {
  assert.ok(TRANSCRIPT_MAX_CHARS >= 10_000);
});

// ── normalizeAppointment ─────────────────────────────────────────────────────
test("normalizeAppointment: null / non-object / missing start → null", () => {
  assert.equal(normalizeAppointment(null), null);
  assert.equal(normalizeAppointment("2026-07-08"), null);
  assert.equal(normalizeAppointment({ title: "Showing" }), null);
  assert.equal(normalizeAppointment({ start: "not a date" }), null);
});
test("normalizeAppointment: canonical fields pass through as ISO", () => {
  const a = normalizeAppointment({ start: "2026-07-08T15:00:00Z", end: "2026-07-08T15:30:00Z", title: "Showing", location: "12 Elm St" });
  assert.equal(a.start, "2026-07-08T15:00:00.000Z");
  assert.equal(a.end, "2026-07-08T15:30:00.000Z");
  assert.equal(a.title, "Showing");
  assert.equal(a.location, "12 Elm St");
});
test("normalizeAppointment: accepts alternate DynamoDB-ish spellings", () => {
  const a = normalizeAppointment({ start_time: 1782226800000, end_time: 1782228600000, notes: "bring ID", address: "12 Elm" });
  assert.equal(a.start, new Date(1782226800000).toISOString());
  assert.equal(a.end, new Date(1782228600000).toISOString());
  assert.equal(a.description, "bring ID");
  assert.equal(a.location, "12 Elm");
  assert.equal(normalizeAppointment({ starts_at: "2026-07-08T15:00:00Z" }).start, "2026-07-08T15:00:00.000Z");
});
test("normalizeAppointment: defaults title, tolerates missing end", () => {
  const a = normalizeAppointment({ start: "2026-07-08T15:00:00Z" });
  assert.equal(a.end, null);
  assert.match(a.title, /LeadPulse AI/);
});

// ── buildWritebackNote ───────────────────────────────────────────────────────
test("buildWritebackNote: summary only when no transcript/appointment", () => {
  const note = buildWritebackNote({ qualification: QUAL, lead: LEAD });
  assert.match(note, /Qualification Summary/);
  assert.doesNotMatch(note, /Full conversation transcript/);
  assert.doesNotMatch(note, /📅 Appointment/);
});
test("buildWritebackNote: appends full transcript section", () => {
  const note = buildWritebackNote({
    qualification: QUAL, lead: LEAD,
    transcript: [{ role: "user", content: "hi" }, { role: "assistant", content: "hello!" }],
  });
  assert.match(note, /— Full conversation transcript —\nLead: hi\nAI: hello!/);
  // Summary must still lead the note (agent sees the verdict first).
  assert.ok(note.indexOf("Qualification Summary") < note.indexOf("Full conversation transcript"));
});
test("buildWritebackNote: appointment section rendered when present", () => {
  const note = buildWritebackNote({
    qualification: QUAL, lead: LEAD,
    appointment: { start: "2026-07-08T15:00:00Z", end: "2026-07-08T15:30:00Z", location: "12 Elm St" },
  });
  assert.match(note, /📅 Appointment/);
  assert.match(note, /Start: 2026-07-08T15:00:00\.000Z/);
  assert.match(note, /Where: 12 Elm St/);
});
test("buildWritebackNote: invalid appointment is ignored, note still builds", () => {
  const note = buildWritebackNote({ qualification: QUAL, lead: LEAD, appointment: { title: "no start" } });
  assert.doesNotMatch(note, /📅 Appointment/);
});

// ── buildFubEventBody ────────────────────────────────────────────────────────
test("buildFubEventBody: legacy shape preserved (person, tags, source)", () => {
  const b = buildFubEventBody({ lead: LEAD, qualification: QUAL, note: "N" });
  assert.equal(b.source, "LeadPulse (zillow)");
  assert.equal(b.type, "Property Inquiry");
  assert.equal(b.person.firstName, "Jane");
  assert.equal(b.person.lastName, "Q Public");
  assert.deepEqual(b.person.phones, [{ value: "+15551234567", type: "mobile" }]);
  assert.deepEqual(b.person.emails, [{ value: "j@x.com", type: "personal" }]);
  assert.deepEqual(b.tags, ["LeadPulse AI", "zillow", "hot"]);
  assert.deepEqual(b.property, { address: "12 Elm St" });
  assert.equal(b.note, "N");
});
test("buildFubEventBody: sparse lead → nurture tag, no property, empty arrays", () => {
  const b = buildFubEventBody({ lead: {}, qualification: null, note: "N" });
  assert.equal(b.source, "LeadPulse (website)");
  assert.deepEqual(b.tags, ["LeadPulse AI", "unknown", "nurture"]);
  assert.equal(b.property, undefined);
  assert.deepEqual(b.person.phones, []);
  assert.deepEqual(b.person.emails, []);
});

// ── buildFubAppointmentBody ──────────────────────────────────────────────────
test("buildFubAppointmentBody: invitee bound to created person, no undefineds", () => {
  const appt = normalizeAppointment({ start: "2026-07-08T15:00:00Z", title: "Showing" });
  const b = buildFubAppointmentBody({ appointment: appt, lead: LEAD, personId: 77 });
  assert.equal(b.title, "Showing");
  assert.equal(b.start, "2026-07-08T15:00:00.000Z");
  assert.deepEqual(b.invitees, [{ personId: 77 }]);
  assert.equal("end" in b, false);       // absent end stripped
  assert.equal("location" in b, false);  // empty location stripped
  assert.match(b.description, /Jane Q Public/); // fallback description
});

// ── extractFubPersonId ───────────────────────────────────────────────────────
test("extractFubPersonId: person.id preferred, then personId, then id", () => {
  assert.equal(extractFubPersonId({ id: 1, person: { id: 42 } }), 42);
  assert.equal(extractFubPersonId({ personId: 7 }), 7);
  assert.equal(extractFubPersonId({ id: "13" }), 13);
});
test("extractFubPersonId: garbage → null", () => {
  assert.equal(extractFubPersonId(null), null);
  assert.equal(extractFubPersonId({}), null);
  assert.equal(extractFubPersonId({ id: "abc" }), null);
  assert.equal(extractFubPersonId({ id: -5 }), null);
});

// ── deriveIdempotencyKey ─────────────────────────────────────────────────────
test("deriveIdempotencyKey: deterministic 32-hex for identical inputs", () => {
  const a = deriveIdempotencyKey({ teamId: "t1", phone: "+15551234567", qualification: QUAL });
  const b = deriveIdempotencyKey({ teamId: "t1", phone: "+15551234567", qualification: QUAL });
  assert.equal(a, b);
  assert.match(a, /^[0-9a-f]{32}$/);
});
test("deriveIdempotencyKey: changes when tenant, lead, or answers change", () => {
  const base = deriveIdempotencyKey({ teamId: "t1", phone: "p1", qualification: QUAL });
  assert.notEqual(deriveIdempotencyKey({ teamId: "t2", phone: "p1", qualification: QUAL }), base);
  assert.notEqual(deriveIdempotencyKey({ teamId: "t1", phone: "p2", qualification: QUAL }), base);
  assert.notEqual(deriveIdempotencyKey({ teamId: "t1", phone: "p1", qualification: QUAL.replace("3 months", "6 months") }), base);
});
test("deriveIdempotencyKey: insensitive to JSON key order in the signal", () => {
  const q1 = 'QUALIFICATION_COMPLETE: {"timeline":"3 months","is_hot":true}';
  const q2 = 'QUALIFICATION_COMPLETE: {"is_hot":true,"timeline":"3 months"}';
  assert.equal(
    deriveIdempotencyKey({ teamId: "t1", phone: "p1", qualification: q1 }),
    deriveIdempotencyKey({ teamId: "t1", phone: "p1", qualification: q2 }),
  );
});
test("deriveIdempotencyKey: tolerates missing qualification", () => {
  assert.match(deriveIdempotencyKey({ teamId: "t1", phone: "p1" }), /^[0-9a-f]{32}$/);
});

// ── isRetryableSyncError ─────────────────────────────────────────────────────
test("isRetryableSyncError: network errors (no status) are transient", () => {
  assert.equal(isRetryableSyncError(new Error("fetch failed")), true);
  assert.equal(isRetryableSyncError({}), true);
});
test("isRetryableSyncError: 5xx / 408 / 425 / 429 are transient", () => {
  for (const s of [500, 502, 503, 504, 408, 425, 429]) {
    assert.equal(isRetryableSyncError({ status: s }), true, `status ${s}`);
  }
});
test("isRetryableSyncError: other 4xx are permanent (incl. surviving 401)", () => {
  for (const s of [400, 401, 403, 404, 409, 422]) {
    assert.equal(isRetryableSyncError({ status: s }), false, `status ${s}`);
  }
});
