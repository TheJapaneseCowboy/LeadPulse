// Cost cuts 2026-12-12 (plan A2 + A3): one CloudTrail trail per account, one
// account-wide Lambda Errors alarm instead of 27 per-function alarms per env.
// Reads the Terraform text: these invariants are invisible to handler tests.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";

const read = (f) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
const alarms = read("cloudwatch_alarms.tf");
const trail  = read("cloudtrail.tf");
const vars   = read("variables.tf");
const tfvars = { dev: read("dev.tfvars"), prod: read("prod.tfvars"), staging: read("staging.tfvars") };
const allTf  = readdirSync(new URL("..", import.meta.url)).filter((f) => f.endsWith(".tf")).map(read).join("\n");

// Body of one resource block (brace-balanced).
function block(src, type, name) {
  const start = src.indexOf(`resource "${type}" "${name}" {`);
  if (start < 0) return null;
  let depth = 0;
  for (let i = src.indexOf("{", start); i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}" && --depth === 0) return src.slice(start, i + 1);
  }
  return null;
}
const COUNT = /count\s*=\s*var\.enable_cloudtrail \? 1 : 0/;

test("A3: the per-function error-rate alarms are gone (no alarm iterates local.functions)", () => {
  assert.equal(block(alarms, "aws_cloudwatch_metric_alarm", "lambda_errors"), null, "old resource removed");
  for (const m of allTf.matchAll(/resource "aws_cloudwatch_metric_alarm" "([^"]+)" \{/g)) {
    const b = block(allTf, "aws_cloudwatch_metric_alarm", m[1]);
    assert.equal(/for_each\s*=\s*local\.functions/.test(b), false, `${m[1]} must not fan out per function`);
  }
});

test("A3: one account-wide Lambda Errors alarm, undimensioned, absolute threshold, wired to the alerts topic", () => {
  const b = block(alarms, "aws_cloudwatch_metric_alarm", "lambda_errors_total");
  assert.ok(b, "lambda_errors_total exists");
  assert.match(b, /namespace\s*=\s*"AWS\/Lambda"/);
  assert.match(b, /metric_name\s*=\s*"Errors"/);
  assert.match(b, /statistic\s*=\s*"Sum"/);
  assert.equal(/dimensions/.test(b), false, "no FunctionName dimension: the sum over every function is ONE metric");
  assert.equal(/metric_query/.test(b), false, "plain metric alarm, not metric math (one billable metric)");
  assert.match(b, /threshold\s*=\s*0\b/);
  assert.match(b, /comparison_operator\s*=\s*"GreaterThanThreshold"/);
  assert.match(b, /treat_missing_data\s*=\s*"notBreaching"/);
  assert.match(b, /alarm_actions\s*=\s*\[aws_sns_topic\.alerts\.arn\]/);
  assert.match(b, /ok_actions\s*=\s*\[aws_sns_topic\.alerts\.arn\]/);
});

test("A3: billable alarm metrics per environment stay at or under 16 (was 67)", () => {
  let metrics = 0;
  for (const m of allTf.matchAll(/resource "aws_cloudwatch_metric_alarm" "([^"]+)" \{/g)) {
    const b = block(allTf, "aws_cloudwatch_metric_alarm", m[1]);
    const head = b.split("\n").slice(0, 3).join("\n");
    assert.equal(/for_each/.test(head), false, `${m[1]}: a fan-out here breaks this static count`);
    const count = head.match(/count\s*=\s*(.+)/);
    if (count) assert.match(count[1], /^var\.enable_cloudtrail \? 1 : 0/, `${m[1]}: only the trail toggle may gate an alarm`);
    const inner = (b.match(/metric\s*\{/g) ?? []).length; // metric blocks inside metric_query
    metrics += inner > 0 ? inner : 1;
  }
  assert.ok(metrics <= 16, `${metrics} billable alarm metrics per env`);
});

test("A2: enable_cloudtrail variable exists, defaults to true (prod zero-diff), dev turns it off, prod and staging do not", () => {
  const v = vars.slice(vars.indexOf('variable "enable_cloudtrail"'));
  assert.ok(v.length > 0, "variable declared");
  assert.match(v.slice(0, v.indexOf("}")), /type\s*=\s*bool/);
  assert.match(v.slice(0, v.indexOf("}")), /default\s*=\s*true/);
  assert.match(tfvars.dev, /^enable_cloudtrail\s*=\s*false\s*$/m, "dev drops its trail");
  assert.equal(/^enable_cloudtrail\s*=\s*false/m.test(tfvars.prod), false, "prod keeps the one free trail");
  assert.equal(/^enable_cloudtrail\s*=\s*false/m.test(tfvars.staging), false);
});

test("A2: every trail-dependent resource is count-gated, indexed, and has a moved block (rename, never replace)", () => {
  const gated = [
    [trail, "aws_cloudwatch_log_group", "trail"],
    [trail, "aws_iam_role", "trail_to_logs"],
    [trail, "aws_iam_role_policy", "trail_to_logs"],
    [trail, "aws_cloudtrail", "main"],
    [alarms, "aws_cloudwatch_log_metric_filter", "cognito_auth_fail"],
    [alarms, "aws_cloudwatch_metric_alarm", "cognito_auth_fail"],
  ];
  for (const [src, type, name] of gated) {
    const b = block(src, type, name);
    assert.ok(b, `${type}.${name} exists`);
    assert.match(b, COUNT, `${type}.${name} gated on var.enable_cloudtrail`);
    const moved = new RegExp(`moved \\{\\s*from\\s*=\\s*${type}\\.${name}\\s*to\\s*=\\s*${type}\\.${name}\\[0\\]\\s*\\}`);
    assert.match(src, moved, `${type}.${name} has a moved block to [0]`);
  }
  // No reference may address a count-gated resource without [0].
  const bare = /(aws_cloudwatch_log_group\.trail|aws_iam_role\.trail_to_logs|aws_cloudtrail\.main|aws_cloudwatch_log_metric_filter\.cognito_auth_fail|aws_cloudwatch_metric_alarm\.cognito_auth_fail)\.(?!\[)/g;
  const hits = [...allTf.matchAll(bare)].map((m) => m[0]);
  assert.deepEqual(hits, [], `un-indexed references: ${hits.join(", ")}`);
  // The S3 audit bucket is NOT gated: existing logs stay.
  assert.equal(COUNT.test(block(trail, "aws_s3_bucket", "trail")), false, "trail bucket stays in every env");
});

test("A2: the trail still records all management events, multi-region, where it exists", () => {
  const b = block(trail, "aws_cloudtrail", "main");
  assert.match(b, /is_multi_region_trail\s*=\s*true/);
  assert.match(b, /include_global_service_events\s*=\s*true/);
  assert.match(b, /read_write_type\s*=\s*"All"/);
  assert.match(b, /cloud_watch_logs_group_arn\s*=\s*"\$\{aws_cloudwatch_log_group\.trail\[0\]\.arn\}:\*"/);
});
