/**
 * Decide whether the scheduled Playwright run has anything new to test.
 * Prints RUN or SKIP (one word) for the buildspec.
 *
 *   RUN   when FORCE_RUN=true, when there is no previous run marker, or when
 *         the pipeline's Deploy-Dev stage succeeded AFTER the last recorded run.
 *   SKIP  otherwise (nothing deployed to dev since the last run).
 *
 * Reads: codepipeline:ListActionExecutions on the pipeline and the last_run.json
 * marker in the artifacts bucket (written by buildspec_e2e.yml). Fails open to
 * RUN on any error — a broken check must never hide a broken deployment.
 */
import { execFileSync } from "node:child_process";

const PIPELINE = process.env.PIPELINE_NAME || "leadpulse-cicd-pipeline";
const BUCKET   = process.env.VERDICT_BUCKET;
const PREFIX   = process.env.VERDICT_PREFIX || "gate-verdicts";
const REGION   = process.env.AWS_REGION || "us-east-1";

function aws(args) { return JSON.parse(execFileSync("aws", ["--region", REGION, "--output", "json", ...args], { encoding: "utf8" })); }

try {
  if (String(process.env.FORCE_RUN ?? "").toLowerCase() === "true") { console.log("RUN"); process.exit(0); }
  let lastRun = null;
  try {
    const raw = execFileSync("aws", ["--region", REGION, "s3", "cp", `s3://${BUCKET}/${PREFIX}/e2e/last_run.json`, "-"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    lastRun = JSON.parse(raw).ts ?? null;
  } catch { lastRun = null; }
  if (!lastRun) { console.log("RUN"); process.exit(0); }
  const lastRunMs = Date.parse(lastRun.replace(/T(\d{2})(\d{2})(\d{2})Z$/, "T$1:$2:$3Z"));
  const r = aws(["codepipeline", "list-action-executions", "--pipeline-name", PIPELINE, "--max-items", "40"]);
  const deploys = (r.actionExecutionDetails ?? []).filter((a) => a.stageName === "Deploy-Dev" && a.status === "Succeeded");
  const newest = deploys.map((a) => Date.parse(a.lastUpdateTime)).filter(Number.isFinite).sort((a, b) => b - a)[0] ?? 0;
  console.log(newest > lastRunMs ? "RUN" : "SKIP");
} catch (err) {
  console.error(`e2e_should_run: ${err.message} — defaulting to RUN`);
  console.log("RUN");
}
