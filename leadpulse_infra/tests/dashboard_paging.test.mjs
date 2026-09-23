import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { queryPages, leadsFeedParams } from "../lambda_src/dashboard/paging.mjs";

// Fake Query: pre-canned pages keyed by ExclusiveStartKey; records every call.
function fakeQuery(pages) {
  const calls = [];
  const send = async (params) => {
    calls.push(params);
    const idx = params.ExclusiveStartKey?.i ?? 0;
    const items = pages[idx] ?? [];
    const last  = idx + 1 < pages.length ? { i: idx + 1 } : undefined;
    return { Items: items, ...(last ? { LastEvaluatedKey: last } : {}) };
  };
  return { send, calls };
}

test("queryPages: follows LastEvaluatedKey to the end and concatenates in order", async () => {
  const { send, calls } = fakeQuery([[1, 2], [3], [4, 5, 6]]);
  const out = await queryPages(send, { TableName: "t" });
  assert.deepEqual(out, [1, 2, 3, 4, 5, 6]);
  assert.equal(calls.length, 3);
  assert.equal(calls[0].ExclusiveStartKey, undefined);
  assert.deepEqual(calls[1].ExclusiveStartKey, { i: 1 });
  assert.deepEqual(calls[2].ExclusiveStartKey, { i: 2 });
});
test("queryPages: single page / empty result", async () => {
  assert.deepEqual(await queryPages(fakeQuery([[7]]).send, {}), [7]);
  assert.deepEqual(await queryPages(fakeQuery([[]]).send, {}), []);
  assert.deepEqual(await queryPages(fakeQuery([]).send, {}), []);
});
test("queryPages: maxItems stops early and trims; does not fetch pages it does not need", async () => {
  const { send, calls } = fakeQuery([[1, 2], [3, 4], [5, 6]]);
  const out = await queryPages(send, {}, { maxItems: 3 });
  assert.deepEqual(out, [1, 2, 3]);
  assert.equal(calls.length, 2);
});
test("queryPages: maxPages is a hard cap (runaway guard for filtered queries)", async () => {
  const pages = Array.from({ length: 10 }, () => []);     // filter matched nothing on any page
  const { send, calls } = fakeQuery(pages);
  const out = await queryPages(send, {}, { maxPages: 4 });
  assert.deepEqual(out, []);
  assert.equal(calls.length, 4);
});
test("queryPages: caller params are not mutated", async () => {
  const params = { TableName: "t", Limit: 100 };
  await queryPages(fakeQuery([[1], [2]]).send, params);
  assert.deepEqual(params, { TableName: "t", Limit: 100 });
});

test("leadsFeedParams: GSI1 recency feed, newest first, tenant-scoped partition key", () => {
  const p = leadsFeedParams({ tableName: "tbl", teamId: "T1" });
  assert.equal(p.IndexName, "lead-status-index");
  assert.equal(p.KeyConditionExpression, "gsi1pk = :pk");
  assert.equal(p.ExpressionAttributeValues[":pk"], "TEAM#T1#LEAD");   // LeadingKeys TEAM#T1#* still holds on the index
  assert.equal(p.ScanIndexForward, false);
  assert.equal(p.Limit, 100);
  assert.equal(p.FilterExpression, undefined);
});
test("leadsFeedParams: /mine adds the assigned_agent filter", () => {
  const p = leadsFeedParams({ tableName: "tbl", teamId: "T1", sub: "agent-sub" });
  assert.equal(p.FilterExpression, "assigned_agent = :sub");
  assert.equal(p.ExpressionAttributeValues[":sub"], "agent-sub");
});

// ── Contract: every LEAD writer must populate gsi1pk/gsi1sk or the lead is invisible in the feed ─
test("every LEAD item writer sets gsi1pk + gsi1sk (else it never appears in /v1/leads)", () => {
  for (const rel of ["../lambda_src/ingest/index.mjs", "../lambda_src/missed_call/records.mjs", "../lambda_src/fub_lead_worker/index.mjs"]) {
    const src = readFileSync(new URL(rel, import.meta.url), "utf8");
    assert.match(src, /gsi1pk:\s+`TEAM#\$\{teamId\}#LEAD`/, rel);
    assert.match(src, /gsi1sk:\s+nowIso/, rel);
  }
});
test("dashboard reads go through queryPages (no bare single-page Query for metrics / leads)", () => {
  const src = readFileSync(new URL("../lambda_src/dashboard/index.mjs", import.meta.url), "utf8");
  assert.match(src, /leadsFeedParams\(/);
  assert.ok((src.match(/queryPages\(/g) ?? []).length >= 2, "metrics + leads paginate");
  assert.doesNotMatch(src, /KeyConditionExpression:\s*"PK = :pk",\n\s*ExpressionAttributeValues: \{ ":pk": `TEAM\$\{teamId\}#LEAD` \},\n\s*Limit/);
});
