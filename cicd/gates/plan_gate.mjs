/**
 * G1 — TERRAFORM PLAN RISK CLASSIFIER (pure core + thin CLI).
 * ═══════════════════════════════════════════════════════════════════════════
 * Reads `terraform show -json` output and classifies the prod diff:
 *   verdict "safe"     → every change is in the allow-list → eligible for
 *                        auto-approval (the approver still requires green
 *                        G2+G3 verdicts before acting).
 *   verdict "escalate" → at least one change requires HUMAN review. The
 *                        pipeline does NOT fail — the approval stage simply
 *                        waits for a person, exactly like today.
 *
 * Encodes the hard rule from the 2026-08 near-misses: NO destroy/replace on
 * stateful resources ever auto-approves. Fail-closed: unparseable plan or
 * unknown resource types escalate.
 *
 * CLI: node plan_gate.mjs <plan.json path>   (exit 0 always unless I/O error;
 * writes verdict JSON to stdout — the buildspec uploads it to the verdicts
 * S3 prefix keyed by commit sha).
 */
import { readFileSync } from "node:fs";

// Actions that mean "something is removed or replaced".
const DESTRUCTIVE = new Set(["delete"]);

// Stateful resource types: destruction is NEVER auto-approvable.
export const PROTECTED_TYPES = Object.freeze([
  "aws_dynamodb_table", "aws_cognito_user_pool", "aws_cognito_user_pool_client",
  "aws_cognito_user_pool_domain", "aws_cognito_identity_provider",
  "aws_route53_record", "aws_route53_zone", "aws_cloudfront_distribution",
  "aws_sqs_queue", "aws_s3_bucket", "aws_secretsmanager_secret",
  "aws_kms_key", "aws_apigatewayv2_api", "aws_apigatewayv2_domain_name",
  "aws_acm_certificate", "aws_cloudtrail",
]);

// Change surface that is routine at this team's deploy cadence.
export const SAFE_TYPES = Object.freeze([
  "aws_lambda_function", "aws_lambda_permission", "aws_lambda_event_source_mapping",
  "aws_iam_role_policy", "aws_iam_role", "aws_iam_role_policy_attachment",
  "aws_cloudwatch_log_group", "aws_cloudwatch_metric_alarm",
  "aws_cloudwatch_event_rule", "aws_cloudwatch_event_target",
  "aws_cloudwatch_log_metric_filter", "null_resource",
  "aws_apigatewayv2_route", "aws_apigatewayv2_integration",
  "aws_cloudfront_function", "aws_s3_bucket_policy",
]);

/** Pure: plan JSON object -> { verdict, reasons[] }. */
export function classifyPlan(plan) {
  const reasons = [];
  const changes = plan?.resource_changes;
  if (!Array.isArray(changes)) return { verdict: "escalate", reasons: ["plan JSON missing resource_changes — fail closed"] };

  for (const rc of changes) {
    const actions = rc?.change?.actions ?? [];
    if (actions.length === 1 && (actions[0] === "no-op" || actions[0] === "read")) continue;
    const type = rc.type ?? "unknown";
    const destructive = actions.some((a) => DESTRUCTIVE.has(a));

    if (destructive && PROTECTED_TYPES.includes(type)) {
      reasons.push(`DESTROY/REPLACE on protected ${rc.address} (${actions.join(",")})`);
    } else if (destructive && type !== "null_resource") {
      reasons.push(`destroy on non-protected ${rc.address} — review`);
    } else if (!SAFE_TYPES.includes(type) && !PROTECTED_TYPES.includes(type)) {
      reasons.push(`unknown-type change ${rc.address} (${type}) — fail closed`);
    } else if (PROTECTED_TYPES.includes(type) && actions.includes("create") && actions.length === 1) {
      // pure create of stateful resource (new queue/GSI host table etc.) — additive, allow.
      continue;
    } else if (PROTECTED_TYPES.includes(type) && actions.includes("update")) {
      reasons.push(`in-place update of stateful ${rc.address} — review`);
    }
  }
  return reasons.length ? { verdict: "escalate", reasons } : { verdict: "safe", reasons: [] };
}

// ── CLI ──────────────────────────────────────────────────────────────────────
if (process.argv[1]?.endsWith("plan_gate.mjs")) {
  const path = process.argv[2];
  let out;
  try {
    out = classifyPlan(JSON.parse(readFileSync(path, "utf8")));
  } catch (e) {
    out = { verdict: "escalate", reasons: [`plan unreadable: ${e.message} — fail closed`] };
  }
  console.log(JSON.stringify({ gate: "plan_gate", green: true, ...out, ts: Date.now() }));
}
