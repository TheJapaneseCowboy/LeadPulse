import { test } from "node:test";
import assert from "node:assert/strict";
import {
  toArchiveAction, classify, isTtlRemoval, unmarshall,
} from "../lambda_src/archiver/transform.mjs";

// KAN-69: stream→S3 archive mapping. The archive is the permanence guarantee
// behind the 180-day hot window — these tests pin the key scheme (idempotent
// replays), the TTL-vs-purge distinction, and poison-record safety.

const NOW = "2026-07-03T00:00:00.000Z";

const leadRecord = (eventName, { ttl = false, image = true } = {}) => ({
  eventName,
  ...(ttl ? { userIdentity: { type: "Service", principalId: "dynamodb.amazonaws.com" } } : {}),
  dynamodb: {
    SequenceNumber: "seq-1",
    Keys: { PK: { S: "TEAM#t1#LEAD" }, SK: { S: "LEAD#+15551234567" } },
    ...(image ? {
      [eventName === "REMOVE" ? "OldImage" : "NewImage"]: {
        PK: { S: "TEAM#t1#LEAD" }, SK: { S: "LEAD#+15551234567" },
        phone: { S: "+15551234567" }, routing_status: { S: "CLAIMED" },
        price: { N: "450000" }, opted_in: { BOOL: true },
        expires_at: { N: "1790000000" },
      },
    } : {}),
  },
});

// ── Key scheme / classification ───────────────────────────────────────────────
test("lead → archive/<team>/leads/<phone>.json", () => {
  assert.deepEqual(classify("TEAM#t1#LEAD", "LEAD#+1555"),
    { entity: "lead", teamId: "t1", suffix: "leads/+1555.json" });
});
test("conversation turn → conversations/<phone>/<ts>.json", () => {
  assert.deepEqual(classify("TEAM#t1#CONV", "+1555#1751500000123"),
    { entity: "conversation_turn", teamId: "t1", suffix: "conversations/+1555/1751500000123.json" });
});
test("optout → optouts/<phone>.json; unrelated partitions are skipped", () => {
  assert.equal(classify("TEAM#t1#OPTOUT", "+1555").suffix, "optouts/+1555.json");
  assert.equal(classify("TEAM#t1", "METADATA"), null);
  assert.equal(classify("SYS#OUTBOX", "x"), null);
  assert.equal(classify("NONCE#t1#abc", "NONCE"), null);
});

// ── Live updates ──────────────────────────────────────────────────────────────
test("INSERT puts the new image at a deterministic key (replay-idempotent)", () => {
  const a = toArchiveAction(leadRecord("INSERT"), NOW);
  const b = toArchiveAction(leadRecord("INSERT"), NOW);
  assert.equal(a.action, "put");
  assert.equal(a.key, "archive/t1/leads/+15551234567.json");
  assert.deepEqual(a, b); // same record → identical object, replays are no-ops
  const body = JSON.parse(a.body);
  assert.equal(body.entity, "lead");
  assert.equal(body.archive_reason, "live_update");
  assert.equal(body.item.price, 450000);          // N unmarshalled
  assert.equal(body.item.opted_in, true);          // BOOL unmarshalled
  assert.equal("expires_at" in body.item, false);  // archive never expires
});
test("MODIFY overwrites the same key with the latest state", () => {
  const a = toArchiveAction(leadRecord("MODIFY"), NOW);
  assert.equal(a.action, "put");
  assert.equal(a.key, "archive/t1/leads/+15551234567.json");
});

// ── TTL expiry vs user delete (purge) ────────────────────────────────────────
test("TTL REMOVE finalizes the archived object from the OLD image", () => {
  const a = toArchiveAction(leadRecord("REMOVE", { ttl: true }), NOW);
  assert.equal(a.action, "put");
  assert.equal(JSON.parse(a.body).archive_reason, "ttl_expiry");
  assert.equal(JSON.parse(a.body).item.routing_status, "CLAIMED"); // last state preserved
});
test("user-initiated REMOVE (account purge) is skipped — never resurrect purged data", () => {
  const a = toArchiveAction(leadRecord("REMOVE"), NOW);
  assert.deepEqual(a, { action: "skip", reason: "user_delete" });
});
test("isTtlRemoval requires the DynamoDB service principal", () => {
  assert.equal(isTtlRemoval(leadRecord("REMOVE", { ttl: true })), true);
  assert.equal(isTtlRemoval(leadRecord("REMOVE")), false);
  const spoofed = leadRecord("REMOVE");
  spoofed.userIdentity = { type: "AssumedRole", principalId: "dynamodb.amazonaws.com" };
  assert.equal(isTtlRemoval(spoofed), false);
});

// ── Poison-record safety ──────────────────────────────────────────────────────
test("malformed records skip, never throw (shard must not stall)", () => {
  assert.equal(toArchiveAction({}).action, "skip");
  assert.equal(toArchiveAction(null).action, "skip");
  assert.equal(toArchiveAction({ eventName: "INSERT", dynamodb: {} }).action, "skip");
  assert.equal(toArchiveAction(leadRecord("INSERT", { image: false })).action, "skip");
  assert.equal(toArchiveAction(leadRecord("WEIRD_EVENT")).action, "skip");
});

// ── Unmarshaller ──────────────────────────────────────────────────────────────
test("unmarshall handles nested M/L and scalar types", () => {
  const v = unmarshall({ M: { a: { L: [{ N: "1" }, { S: "x" }, { NULL: true }] }, b: { SS: ["p", "q"] } } });
  assert.deepEqual(v, { a: [1, "x", null], b: ["p", "q"] });
});
