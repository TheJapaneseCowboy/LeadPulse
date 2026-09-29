/**
 * G2 — COLD-START SWEEP (dev after Deploy-Dev; prod after Apply-Prod).
 * ═══════════════════════════════════════════════════════════════════════════
 * Invokes every SAFE-LISTED lambda (see safety_map.mjs — QA-reviewed control)
 * once with an empty payload and fails on init-phase crashes. Zero npm deps:
 * shells out to the AWS CLI present in CodeBuild. Prod scope: these
 * invocations execute no writes — every listed handler rejects {} at
 * validation. IAM for the prod gate role lists these function ARNs
 * EXPLICITLY (no wildcards) so this script physically cannot invoke a
 * consumer lambda even if the safety map were edited without review.
 *
 * Usage: node cold_start_sweep.mjs <dev|prod>
 * Exit: 0 all pass · 1 failures (fails the pipeline stage).
 */
import { execFileSync } from "node:child_process";
import { readFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { invokableFunctionNames, classifyInvokeResult } from "./safety_map.mjs";

const env = process.argv[2];
const names = invokableFunctionNames(env); // throws on bad env
const dir = mkdtempSync(join(tmpdir(), "sweep-"));
const failures = [];

for (const fn of names) {
  const out = join(dir, fn + ".json");
  let functionError = null;
  try {
    const meta = execFileSync("aws", [
      "lambda", "invoke", "--function-name", fn,
      "--payload", "e30=", "--cli-binary-format", "base64", // {} — bare payload
      "--region", process.env.AWS_REGION || "us-east-1", out,
    ], { encoding: "utf8" });
    functionError = JSON.parse(meta).FunctionError ?? null;
  } catch (e) {
    failures.push({ fn, kind: "invoke_error", detail: String(e.message).slice(0, 200) });
    continue;
  }
  let payload = null;
  try { payload = JSON.parse(readFileSync(out, "utf8")); } catch { /* non-JSON body = handled */ }
  const verdict = classifyInvokeResult({ functionError, payload });
  if (!verdict.ok) failures.push({ fn, ...verdict });
  console.log(`${verdict.ok ? "PASS" : "FAIL"} ${fn}${verdict.ok ? "" : " — " + verdict.kind}`);
}

const green = failures.length === 0;
console.log(JSON.stringify({ gate: `sweep_${env}`, green, failures, checked: names.length, ts: Date.now() }));
process.exit(green ? 0 : 1);
