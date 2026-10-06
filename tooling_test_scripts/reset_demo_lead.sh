#!/usr/bin/env bash
# =============================================================================
# reset_demo_lead.sh — wipe one lead phone's state in a tenant so the next
# inbound lead for that phone starts a FRESH conversation (first-contact
# disclosure, PENDING routing, no stale appointment or pause).
#
# Deletes, for TEAM_ID + LEAD_PHONE, in the environment's master table:
#   TEAM#<id>#LEAD    / LEAD#<phone>          the lead record (routing_status, claim)
#   TEAM#<id>#CONV    / <phone>#<ts>  (all)   the transcript the ai Lambda replays
#   TEAM#<id>#APPT    / LEAD#<phone>#<start>  booked slots (also busy time for the AI)
#   TEAM#<id>#PAUSE   / <phone>               human-takeover pause
#   TEAM#<id>#OPTOUT  / <phone>               STOP suppression (only if you texted STOP)
# Not touched: the consent-provenance table (audit record), DEDUP rows (the test
# page sends a unique email per lead, so the 48 h phone+email dedup never hits),
# agent LPP scores, the round-robin pointer, FUB.
#
# Usage:  tooling_test_scripts/reset_demo_lead.sh <dev|prod> <TEAM_ID> <+1E164 phone>
#         e.g. tooling_test_scripts/reset_demo_lead.sh dev TEAM-9c98... +17375550123
# Needs:  AWS CLI with rights on the table (dynamodb:Query, BatchWriteItem).
# =============================================================================
set -euo pipefail

ENV="${1:-}"; TEAM_ID="${2:-}"; PHONE="${3:-}"
if [[ -z "$ENV" || -z "$TEAM_ID" || -z "$PHONE" ]]; then
  echo "usage: $0 <dev|prod> <TEAM_ID> <+1E164 phone>" >&2; exit 2
fi
case "$ENV" in dev|prod) ;; *) echo "env must be dev or prod" >&2; exit 2;; esac
[[ "$PHONE" == +* ]] || { echo "phone must be E.164, e.g. +15125550142" >&2; exit 2; }

TABLE="leadpulse-${ENV}-master"
REGION="${AWS_REGION:-us-east-1}"
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT

# Collect {PK,SK} pairs to delete. Exact keys first, then begins_with queries.
KEYS="$TMP/keys.jsonl"; : > "$KEYS"
printf '{"PK":{"S":"%s"},"SK":{"S":"%s"}}\n' "TEAM#${TEAM_ID}#LEAD"   "LEAD#${PHONE}" >> "$KEYS"
printf '{"PK":{"S":"%s"},"SK":{"S":"%s"}}\n' "TEAM#${TEAM_ID}#PAUSE"  "${PHONE}"      >> "$KEYS"
printf '{"PK":{"S":"%s"},"SK":{"S":"%s"}}\n' "TEAM#${TEAM_ID}#OPTOUT" "${PHONE}"      >> "$KEYS"

query_keys() { # $1 = PK, $2 = SK prefix
  aws dynamodb query --table-name "$TABLE" --region "$REGION" \
    --key-condition-expression "PK = :pk AND begins_with(SK, :sk)" \
    --expression-attribute-values "{\":pk\":{\"S\":\"$1\"},\":sk\":{\"S\":\"$2\"}}" \
    --projection-expression "PK, SK" --output json \
  | python3 -c 'import sys,json
for it in json.load(sys.stdin).get("Items", []):
    print(json.dumps({"PK": it["PK"], "SK": it["SK"]}))'
}
query_keys "TEAM#${TEAM_ID}#CONV" "${PHONE}#"       >> "$KEYS"
query_keys "TEAM#${TEAM_ID}#APPT" "LEAD#${PHONE}#"  >> "$KEYS"

TOTAL=$(wc -l < "$KEYS" | tr -d ' ')
echo "table=$TABLE team=$TEAM_ID phone=$PHONE → deleting up to $TOTAL item(s) (3 are exact keys that may not exist)"

# BatchWriteItem takes 25 deletes per call; unprocessed items are retried once.
# The Python runs from a file, not from stdin: with `python3 -` the aws child
# processes inherited the heredoc on stdin and macOS bash 3.2 fed the delimiter
# line to the interpreter (NameError after "done", 2026-10-06).
cat > "$TMP/delete.py" <<'PY'
import json, subprocess, sys
keys_path, table, region = sys.argv[1:4]
keys = [json.loads(l) for l in open(keys_path) if l.strip()]
def batch(items):
    req = {table: [{"DeleteRequest": {"Key": k}} for k in items]}
    out = subprocess.run(["aws", "dynamodb", "batch-write-item", "--region", region,
                          "--request-items", json.dumps(req), "--output", "json"],
                         check=True, capture_output=True, text=True, stdin=subprocess.DEVNULL).stdout
    return json.loads(out).get("UnprocessedItems", {}).get(table, [])
left = []
for i in range(0, len(keys), 25):
    left += batch(keys[i:i+25])
if left:
    left = batch([r["DeleteRequest"]["Key"] for r in left])
print("done" if not left else f"WARNING: {len(left)} item(s) unprocessed, rerun")
PY
python3 "$TMP/delete.py" "$KEYS" "$TABLE" "$REGION"
