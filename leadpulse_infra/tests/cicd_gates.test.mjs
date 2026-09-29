/**
 * CI/CD gate pure-logic tests (code under cicd/gates/ — NOT product lambdas).
 * Covers: G1 plan-risk classifier decisions incl. the 2026-08 near-miss
 * shapes, sweep safety-map completeness vs the product lambda inventory, and
 * invoke-result classification for the init-crash signatures we actually saw.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, statSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { classifyPlan, PROTECTED_TYPES } from "../../cicd/gates/plan_gate.mjs";
import { INVOKABLE, EXCLUDED, invokableFunctionNames, classifyInvokeResult } from "../../cicd/gates/safety_map.mjs";

const rc = (type, address, actions) => ({ type, address, change: { actions } });

test("G1: lambda code + IAM churn is safe", () => {
  const plan = { resource_changes: [
    rc("aws_lambda_function", "aws_lambda_function.fn[\"ai\"]", ["update"]),
    rc("aws_iam_role_policy", "aws_iam_role_policy.ai", ["update"]),
    rc("null_resource", "null_resource.install_dependencies[\"ai\"]", ["delete", "create"]),
    rc("aws_cloudwatch_metric_alarm", "aws_cloudwatch_metric_alarm.x", ["create"]),
  ]};
  assert.equal(classifyPlan(plan).verdict, "safe");
});

test("G1: the 2026-08 near-miss shapes ALL escalate", () => {
  // dev->prod conversion plan: destroy the data table
  assert.equal(classifyPlan({ resource_changes: [rc("aws_dynamodb_table", "aws_dynamodb_table.main", ["delete", "create"])] }).verdict, "escalate");
  // repoint apex DNS
  assert.equal(classifyPlan({ resource_changes: [rc("aws_route53_record", "aws_route53_record.turn_apex[0]", ["delete", "create"])] }).verdict, "escalate");
  // SNS-style stateful replace (queue analog)
  assert.equal(classifyPlan({ resource_changes: [rc("aws_sqs_queue", "aws_sqs_queue.lead_queue", ["delete", "create"])] }).verdict, "escalate");
  // in-place update of a stateful resource still reviews
  assert.equal(classifyPlan({ resource_changes: [rc("aws_cognito_user_pool", "aws_cognito_user_pool.brokers", ["update"])] }).verdict, "escalate");
});

test("G1: additive stateful create is allowed; unknown types fail closed", () => {
  assert.equal(classifyPlan({ resource_changes: [rc("aws_sqs_queue", "aws_sqs_queue.new_dlq", ["create"])] }).verdict, "safe");
  assert.equal(classifyPlan({ resource_changes: [rc("aws_wafv2_web_acl", "aws_wafv2_web_acl.x", ["update"])] }).verdict, "escalate");
  assert.equal(classifyPlan({}).verdict, "escalate");
  assert.ok(PROTECTED_TYPES.includes("aws_dynamodb_table"));
});

test("safety map: every product lambda is either invokable or explicitly excluded", () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..", "lambda_src");
  const found = [];
  (function walk(dir) {
    for (const e of readdirSync(dir)) {
      const p = join(dir, e);
      if (!statSync(p).isDirectory() || e === "node_modules") continue;
      if (existsSync(join(p, "index.mjs"))) found.push(e);
      walk(p);
    }
  })(root);
  const known = new Set([...INVOKABLE, ...Object.keys(EXCLUDED)]);
  const unmapped = found.filter((f) => !known.has(f) && f !== "oauth" && f !== "outbox_flush");
  // oauth/outbox_flush are nested dirs whose function names differ; they are
  // covered via their canonical names (cal_google_oauth / outbox_flush).
  assert.deepEqual(unmapped, [], `lambdas missing from safety map: ${unmapped}`);
});

test("sweep classification: init crashes fail, handled responses pass", () => {
  assert.equal(classifyInvokeResult({ functionError: null, payload: { statusCode: 401 } }).ok, true);
  assert.equal(classifyInvokeResult({ functionError: "Unhandled", payload: { errorType: "Runtime.ImportModuleError", errorMessage: "Cannot find package 'twilio'" } }).kind, "init_crash");
  assert.equal(classifyInvokeResult({ functionError: "Unhandled", payload: { errorType: "ValidationException", errorMessage: "The table does not have the specified index: due-index" } }).kind, "unhandled_error");
  assert.equal(invokableFunctionNames("dev")[0], "leadpulse-dev-authorizer");
  assert.throws(() => invokableFunctionNames("staging"));
});
