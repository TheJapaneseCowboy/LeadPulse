/**
 * Pure stream→archive transform (KAN-69) — node builtins only, unit-testable.
 *
 * Maps a DynamoDB Streams record to an S3 archive action. The archive is the
 * permanent, append-style copy of every lead, conversation turn, and opt-out
 * marker; the DynamoDB TTL (180d) only bounds the HOT window.
 *
 * Key design (deterministic → idempotent under stream replays):
 *   LEAD    TEAM#<t>#LEAD   / LEAD#<phone>  → archive/<t>/leads/<phone>.json
 *   CONV    TEAM#<t>#CONV   / <phone>#<ts>  → archive/<t>/conversations/<phone>/<ts>.json
 *   OPTOUT  TEAM#<t>#OPTOUT / <phone>       → archive/<t>/optouts/<phone>.json
 *
 * Event handling:
 *   INSERT / MODIFY               → put NEW image (latest state wins)
 *   REMOVE by the TTL service     → put OLD image, archive_reason=ttl_expiry
 *   REMOVE by a user/role (purge) → skip — account_purge sweeps the S3 prefix;
 *                                   re-writing here would resurrect purged data.
 */

// Minimal DynamoDB AttributeValue → JS unmarshaller (S/N/BOOL/NULL/M/L/SS/NS).
export function unmarshall(av) {
  if (av === null || av === undefined) return null;
  if ("S" in av) return av.S;
  if ("N" in av) return Number(av.N);
  if ("BOOL" in av) return av.BOOL;
  if ("NULL" in av) return null;
  if ("SS" in av) return [...av.SS];
  if ("NS" in av) return av.NS.map(Number);
  if ("L" in av) return av.L.map(unmarshall);
  if ("M" in av) return unmarshallMap(av.M);
  return null; // B/BS unsupported by design — none of the archived entities use them
}
export function unmarshallMap(m) {
  const out = {};
  for (const [k, v] of Object.entries(m ?? {})) out[k] = unmarshall(v);
  return out;
}

/** TTL deletions arrive with the DynamoDB service principal as the actor. */
export function isTtlRemoval(record) {
  return record?.eventName === "REMOVE" &&
         record?.userIdentity?.type === "Service" &&
         record?.userIdentity?.principalId === "dynamodb.amazonaws.com";
}

// PK/SK → { entity, teamId, s3KeySuffix } | null (not an archived entity).
export function classify(pk, sk) {
  let m = /^TEAM#(.+)#LEAD$/.exec(pk ?? "");
  if (m) {
    const phone = String(sk ?? "").startsWith("LEAD#") ? sk.slice(5) : null;
    return phone ? { entity: "lead", teamId: m[1], suffix: `leads/${phone}.json` } : null;
  }
  m = /^TEAM#(.+)#CONV$/.exec(pk ?? "");
  if (m) {
    const s = String(sk ?? "");
    const i = s.lastIndexOf("#");
    if (i <= 0) return null;
    const phone = s.slice(0, i), ts = s.slice(i + 1);
    return { entity: "conversation_turn", teamId: m[1], suffix: `conversations/${phone}/${ts}.json` };
  }
  m = /^TEAM#(.+)#OPTOUT$/.exec(pk ?? "");
  if (m && sk) return { entity: "optout", teamId: m[1], suffix: `optouts/${sk}.json` };
  return null;
}

/**
 * Stream record → { action:"put", key, body } | { action:"skip", reason }.
 * Never throws on malformed input — a poison record must not stall the shard.
 */
export function toArchiveAction(record, nowIso = new Date().toISOString()) {
  const d = record?.dynamodb;
  const keys = d?.Keys;
  const pk = keys?.PK?.S, sk = keys?.SK?.S;
  if (!pk || !sk) return { action: "skip", reason: "no_keys" };

  const cls = classify(pk, sk);
  if (!cls) return { action: "skip", reason: "not_archived_entity" };

  const name = record.eventName;
  let image, reason;
  if (name === "INSERT" || name === "MODIFY") {
    image = d.NewImage;
    reason = "live_update";
  } else if (name === "REMOVE") {
    if (!isTtlRemoval(record)) return { action: "skip", reason: "user_delete" }; // purge path
    image = d.OldImage;
    reason = "ttl_expiry";
  } else {
    return { action: "skip", reason: "unknown_event" };
  }
  if (!image) return { action: "skip", reason: "no_image" };

  const item = unmarshallMap(image);
  delete item.expires_at; // hot-window artifact; the archive does not expire
  return {
    action: "put",
    key: `archive/${cls.teamId}/${cls.suffix}`,
    body: JSON.stringify({
      entity: cls.entity,
      team_id: cls.teamId,
      archived_at: nowIso,
      archive_reason: reason,
      item,
    }),
  };
}
