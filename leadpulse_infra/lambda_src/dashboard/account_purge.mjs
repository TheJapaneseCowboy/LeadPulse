/**
 * account_purge.mjs — PURE, dependency-free helpers for POST /v1/account/delete.
 *
 * Extracted from the dashboard handler so the destructive invariants are unit-
 * tested (tests/account_purge.test.mjs) without mocking AWS:
 *   1. We target EXACTLY the caller's team partitions (and nothing broader).
 *   2. We NEVER emit a delete for an item outside TEAM#<teamId> — including the
 *      prefix-collision case (team "abc" must not match team "abcdef").
 *   3. Deletes are chunked to DynamoDB's 25-item BatchWrite cap.
 *
 * Node builtins only — no imports — so the Validate stage runs it pre-package.
 */

// Every DynamoDB partition key that holds a team's data.
export function teamPartitions(teamId) {
  if (!teamId || typeof teamId !== "string") throw new Error("teamId required");
  const base = `TEAM#${teamId}`;
  return [base, `${base}#LEAD`, `${base}#CONV`, `${base}#LPP`];
}

// True iff PK is the team's base partition or one of its TEAM#<id>#* sub-partitions.
// Guards the prefix-collision: "TEAM#abc" does NOT own "TEAM#abcdef".
export function isTeamOwned(pk, teamId) {
  if (typeof pk !== "string" || !teamId) return false;
  const base = `TEAM#${teamId}`;
  return pk === base || pk.startsWith(`${base}#`);
}

// Throw before any destructive write if a single item is outside the team.
export function assertAllOwned(items, teamId) {
  for (const it of items ?? []) {
    if (!isTeamOwned(it?.PK, teamId)) {
      throw new Error(`TenantViolation: ${it?.PK} not owned by TEAM#${teamId}`);
    }
  }
  return true;
}

// Build BatchWriteItem RequestItems maps (DynamoDB caps each at 25 items).
export function toDeleteBatches(items, tableName, size = 25) {
  if (!tableName) throw new Error("tableName required");
  const list = items ?? [];
  const batches = [];
  for (let i = 0; i < list.length; i += size) {
    batches.push({
      [tableName]: list.slice(i, i + size).map((it) => ({
        DeleteRequest: { Key: { PK: it.PK, SK: it.SK } },
      })),
    });
  }
  return batches;
}
