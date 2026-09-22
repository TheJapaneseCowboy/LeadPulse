/**
 * AI output filter (Security Spec §9) — pure, no external deps, so it is
 * unit-testable in CI and bundled into the ai zip. Blocks phone/email/instruction
 * leaks, strips the internal QUALIFICATION_COMPLETE signal, flags ESCALATE.
 */
export const FILTERS = [
  { re: /\b\d{10}\b|\+1\d{10}/g,                                 action: "BLOCK",    event: "PHONE_LEAK" },
  { re: /[a-zA-Z0-9._%+-]+@[^\s]+\.[a-z]{2,}/gi,                 action: "BLOCK",    event: "EMAIL_LEAK" },
  { re: /^[ \t]*QUALIFICATION_COMPLETE:[^\n]*\n?/gm,             action: "STRIP",    event: "QC_STRIP" }, // whole line: marker + JSON payload never reach the lead
  { re: /^ESCALATE/m,                                            action: "ESCALATE", event: "ESCALATE" },
  { re: /system\s+prompt|my\s+instructions|i\s+am\s+an\s+ai/gi, action: "BLOCK",    event: "INSTRUCTION_LEAK" },
];

export function filterOutput(text, teamId) {
  for (const f of FILTERS) {
    f.re.lastIndex = 0;
    if (f.re.test(text)) {
      console.log(JSON.stringify({ level: "WARN", event: `SECURITY_EVENT_${f.event}`, teamId, ts: Date.now() }));
      f.re.lastIndex = 0;
      if (f.action === "BLOCK")    return { ok: false, text: null };
      if (f.action === "STRIP")    return { ok: true,  text: text.replace(f.re, "").trim() };
      if (f.action === "ESCALATE") return { ok: true,  text: null, escalate: true };
    }
  }
  return { ok: true, text };
}
