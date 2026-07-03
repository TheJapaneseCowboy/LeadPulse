import { test } from "node:test";
import assert from "node:assert/strict";
import {
  teamPartitions,
  isTeamOwned,
  assertAllOwned,
  toDeleteBatches,
  archivePrefix,
  toS3DeleteBatches,
} from "../lambda_src/dashboard/account_purge.mjs";

// ── teamPartitions: target EXACTLY this team's partitions ────────────────────
test("teamPartitions: returns the 5 team partitions (KAN-69 adds OPTOUT)", () => {
  assert.deepEqual(teamPartitions("abc"), [
    "TEAM#abc",
    "TEAM#abc#LEAD",
    "TEAM#abc#CONV",
    "TEAM#abc#LPP",
    "TEAM#abc#OPTOUT",
  ]);
});

test("teamPartitions: every PK is scoped to this team", () => {
  for (const pk of teamPartitions("xyz")) {
    assert.ok(pk === "TEAM#xyz" || pk.startsWith("TEAM#xyz#"), `${pk} must be team-scoped`);
  }
});

test("teamPartitions: rejects an empty/invalid teamId", () => {
  assert.throws(() => teamPartitions(""), /teamId required/);
  assert.throws(() => teamPartitions(undefined), /teamId required/);
  assert.throws(() => teamPartitions(123), /teamId required/);
});

// ── isTeamOwned: the cross-tenant guard, incl. prefix collision ──────────────
test("isTeamOwned: base partition and sub-partitions are owned", () => {
  assert.equal(isTeamOwned("TEAM#abc", "abc"), true);
  assert.equal(isTeamOwned("TEAM#abc#LEAD", "abc"), true);
  assert.equal(isTeamOwned("TEAM#abc#CONV", "abc"), true);
});

test("isTeamOwned: a different team is NOT owned", () => {
  assert.equal(isTeamOwned("TEAM#def", "abc"), false);
  assert.equal(isTeamOwned("TEAM#def#LEAD", "abc"), false);
});

test("isTeamOwned: prefix collision is NOT owned (abc must not match abcdef)", () => {
  assert.equal(isTeamOwned("TEAM#abcdef", "abc"), false);
  assert.equal(isTeamOwned("TEAM#abcdef#LEAD", "abc"), false);
});

test("isTeamOwned: non-string / missing inputs are not owned", () => {
  assert.equal(isTeamOwned(undefined, "abc"), false);
  assert.equal(isTeamOwned("TEAM#abc", ""), false);
});

// ── assertAllOwned: never delete outside the team ────────────────────────────
test("assertAllOwned: passes when every item belongs to the team", () => {
  const items = [{ PK: "TEAM#abc", SK: "METADATA" }, { PK: "TEAM#abc#LEAD", SK: "LEAD#1" }];
  assert.equal(assertAllOwned(items, "abc"), true);
});

test("assertAllOwned: THROWS if any item is from another team", () => {
  const items = [{ PK: "TEAM#abc", SK: "METADATA" }, { PK: "TEAM#def", SK: "METADATA" }];
  assert.throws(() => assertAllOwned(items, "abc"), /TenantViolation/);
});

test("assertAllOwned: empty/missing list is a no-op", () => {
  assert.equal(assertAllOwned([], "abc"), true);
  assert.equal(assertAllOwned(undefined, "abc"), true);
});

// ── toDeleteBatches: correct shape + 25-item DynamoDB cap ────────────────────
test("toDeleteBatches: empty input yields no batches", () => {
  assert.deepEqual(toDeleteBatches([], "tbl"), []);
});

test("toDeleteBatches: builds the DeleteRequest shape keyed by table", () => {
  const out = toDeleteBatches([{ PK: "TEAM#abc", SK: "METADATA" }], "tbl");
  assert.deepEqual(out, [
    { tbl: [{ DeleteRequest: { Key: { PK: "TEAM#abc", SK: "METADATA" } } }] },
  ]);
});

test("toDeleteBatches: chunks at the 25-item BatchWrite cap", () => {
  const items = Array.from({ length: 26 }, (_, i) => ({ PK: "TEAM#abc#LEAD", SK: `LEAD#${i}` }));
  const batches = toDeleteBatches(items, "tbl");
  assert.equal(batches.length, 2);
  assert.equal(batches[0].tbl.length, 25);
  assert.equal(batches[1].tbl.length, 1);
  // total deletes preserved
  assert.equal(batches.reduce((n, b) => n + b.tbl.length, 0), 26);
});

test("toDeleteBatches: requires a table name", () => {
  assert.throws(() => toDeleteBatches([{ PK: "x", SK: "y" }], ""), /tableName required/);
});

// ── KAN-69: S3 archive purge helpers ─────────────────────────────────────────
test("archivePrefix: team-scoped with trailing slash (no prefix collision)", () => {
  assert.equal(archivePrefix("abc"), "archive/abc/");
  assert.ok(!"archive/abcdef/leads/x.json".startsWith(archivePrefix("abc")));
  assert.throws(() => archivePrefix(""), /teamId required/);
});
test("toS3DeleteBatches: chunks to the 1000-key DeleteObjects cap", () => {
  const objs = Array.from({ length: 2001 }, (_, i) => ({ Key: `k${i}`, VersionId: `v${i}` }));
  const batches = toS3DeleteBatches(objs);
  assert.equal(batches.length, 3);
  assert.equal(batches[0].length, 1000);
  assert.equal(batches[2].length, 1);
  assert.deepEqual(batches[0][0], { Key: "k0", VersionId: "v0" }); // version kept — real purge
});
test("toS3DeleteBatches: omits VersionId when absent; empty input → no batches", () => {
  assert.deepEqual(toS3DeleteBatches([{ Key: "k" }]), [[{ Key: "k" }]]);
  assert.deepEqual(toS3DeleteBatches([]), []);
  assert.deepEqual(toS3DeleteBatches(undefined), []);
});
