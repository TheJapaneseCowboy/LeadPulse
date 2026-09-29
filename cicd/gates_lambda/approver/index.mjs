/**
 * AUTO-APPROVER — resolves the pipeline's Approve-Prod stage when every gate
 * is green AND the plan is classified safe. NOT a product lambda: lives in
 * cicd/gates_lambda/, deployed by the cicd stack, disabled unless
 * var.enable_auto_approval = true (EventBridge rule is count-gated).
 *
 * FAIL-CLOSED BY CONSTRUCTION: this function can only ever call
 * PutApprovalResult with "Approved". On ANY missing verdict, escalated plan,
 * red gate, parse error, or AWS error it does NOTHING — the approval waits
 * for a human exactly as today. It never rejects, never times anything out,
 * and its role allows exactly three actions on exactly this pipeline.
 *
 * Trigger: EventBridge — CodePipeline Action Execution State Change,
 * stage Approve-Prod, state STARTED.
 */
import { CodePipelineClient, GetPipelineStateCommand, GetPipelineExecutionCommand, PutApprovalResultCommand } from "@aws-sdk/client-codepipeline";
import { S3Client, GetObjectCommand } from "@aws-sdk/client-s3";

const cp = new CodePipelineClient({});
const s3 = new S3Client({});
const REQUIRED_GATES = ["plan_gate", "sweep_dev", "dev_e2e"];

const log = (level, event, extra = {}) =>
  console.log(JSON.stringify({ level, event, ...extra, ts: Date.now() }));

async function verdict(bucket, sha, gate) {
  const r = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: `gate-verdicts/${sha}/${gate}.json` }));
  return JSON.parse(await r.Body.transformToString());
}

export const handler = async (event) => {
  const pipeline = event?.detail?.pipeline;
  const executionId = event?.detail?.["execution-id"];
  if (!pipeline || !executionId) return log("INFO", "APPROVER_SKIP", { reason: "not a pipeline event" });
  if (pipeline !== process.env.PIPELINE_NAME) return log("INFO", "APPROVER_SKIP", { reason: "other pipeline" });

  try {
    // Resolve the commit this execution is deploying — verdicts are keyed by sha.
    const exec = await cp.send(new GetPipelineExecutionCommand({ pipelineName: pipeline, pipelineExecutionId: executionId }));
    const sha = exec.pipelineExecution?.artifactRevisions?.[0]?.revisionId;
    if (!sha) return log("WARN", "APPROVER_HOLD", { reason: "no revision id — human approval required" });

    // All gates must exist and be green; plan must be classified safe.
    for (const gate of REQUIRED_GATES) {
      let v;
      try { v = await verdict(process.env.VERDICT_BUCKET, sha, gate); }
      catch { return log("WARN", "APPROVER_HOLD", { reason: `missing verdict ${gate}`, sha }); }
      if (v.green !== true) return log("WARN", "APPROVER_HOLD", { reason: `red gate ${gate}`, sha });
      if (gate === "plan_gate" && v.verdict !== "safe")
        return log("WARN", "APPROVER_HOLD", { reason: "plan escalated to human", detail: v.reasons?.slice(0, 5), sha });
    }

    // Find the in-flight approval token.
    const state = await cp.send(new GetPipelineStateCommand({ name: pipeline }));
    const stage = state.stageStates?.find((s) => s.stageName === "Approve-Prod");
    const action = stage?.actionStates?.find((a) => a.actionName === "ManualApproval");
    const token = action?.latestExecution?.token;
    if (!token) return log("WARN", "APPROVER_HOLD", { reason: "no approval token in flight" });

    await cp.send(new PutApprovalResultCommand({
      pipelineName: pipeline, stageName: "Approve-Prod", actionName: "ManualApproval", token,
      result: { status: "Approved", summary: `Auto-approved: plan safe + gates green (${REQUIRED_GATES.join(", ")}) @ ${sha.slice(0, 10)}` },
    }));
    log("INFO", "AUTO_APPROVED", { sha });
  } catch (err) {
    // Any failure → do nothing → human approves. Never fail toward approval.
    log("ERROR", "APPROVER_ERROR_HOLD", { error: err.message });
  }
};
