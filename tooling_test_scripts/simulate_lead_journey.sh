#!/usr/bin/env bash
# =============================================================================
# simulate_lead_journey.sh — end-to-end lead journey against DEV via curl.
#
# Cast: YOU (agent) own AGENT_PHONE and the dashboard; the LEAD owns LEAD_PHONE.
# The AI's outbound SMS are REAL — watch LEAD_PHONE for every AI turn, then
# either answer by real text from that phone, or use `reply "..."` below to
# inject the same inbound SMS via curl (deterministic, no thumbs involved).
#
# Usage:
#   source tooling_test_scripts/simulate_lead_journey.sh   # loads config + fns
#   inject_lead            # step 1 — signed website lead (TC-3.01)
#   reply "Yes, still interested!"          # step 2..n — lead's SMS turns
#   reply "STOP"           # opt-out test (TC-6.01)  |  reply "START" to resume
#   missed_call            # voice webhook: missed call → text-back (TC-7.01)
#   verify                 # DDB: LEAD / CONV / APPT records for LEAD_PHONE
# =============================================================================

# ── CONFIG — edit these four ─────────────────────────────────────────────────
export TEAM_ID="TEAM-9c9862b57a224a10b11643ee"   # your dev UAT tenant
export LEAD_PHONE="+17372357758"                 # the "lead" cell (real)
export AGENT_PHONE="+15129039675"                # your agent cell (escalations)
export TWILIO_NUMBER="+19569556436"              # tenant's Twilio number

export API="https://api.dev.appointmentturn.com"
export TABLE="leadpulse-dev-master"
export REGION="us-east-1"

# ── secrets (fetched once per shell) ─────────────────────────────────────────
_hmac_secret() {
  aws secretsmanager get-secret-value --secret-id "leadpulse/webhook/$TEAM_ID" \
    --region "$REGION" --query SecretString --output text \
    | python3 -c "import sys,json;print(json.load(sys.stdin)['hmac_secret'])"
}
_auth_token() {
  aws secretsmanager get-secret-value --secret-id "leadpulse/dev/twilio/main" \
    --region "$REGION" --query SecretString --output text \
    | python3 -c "import sys,json;print(json.load(sys.stdin)['authToken'])"
}

# ── STEP 1: inject a signed website lead (journey J3 / TC-3.01) ──────────────
# AC: AI first SMS lands on LEAD_PHONE < 60s with brokerage identity + opt-out.
inject_lead() {
  local SECRET; SECRET="$(_hmac_secret)" || { echo "no webhook secret for $TEAM_ID"; return 1; }
  local BODY SIG
  BODY='{"timestamp":'$(date +%s000)',"nonce":"sim-'$(date +%s)'","opted_in":true,"source":"website","consent_text":"I agree to receive automated text messages from AppointmentTurn about my inquiry. Msg&data rates may apply.","consent_url":"https://dev.appointmentturn.com/","phone":"'"$LEAD_PHONE"'","name":"Simulated Lead","email":"sim-lead@example.com","property_address":"123 Main St, Austin TX"}'
  # python signer — this Mac's openssl output format breaks awk-column parsing
  SIG=$(printf '%s' "$BODY" | SECRET="$SECRET" python3 -c "import sys,hmac,hashlib,os;print(hmac.new(os.environ['SECRET'].encode(),sys.stdin.buffer.read(),hashlib.sha256).hexdigest())")
  curl -sS -i -X POST "$API/v1/webhook/ingest/$TEAM_ID" \
    -H "content-type: application/json" -H "x-webhook-signature: $SIG" -d "$BODY" | head -1
  echo ">> watch $LEAD_PHONE for the AI's first SMS (<60s)"
}

# ── Twilio signature (HMAC-SHA1 base64 over URL + sorted key+value concat) ───
_twilio_sig() { # $1=url, then literal "Key=Value" pairs (NOT url-encoded).
  # parse_qsl was a bug here: it decodes '+' as space, so phone numbers signed
  # wrong (TWILIO_SIG_FAIL, 2026-08-27). Pairs are passed raw instead.
  python3 - "$@" <<'PY'
import sys, hmac, hashlib, base64, os
url = sys.argv[1]
pairs = [a.split("=", 1) for a in sys.argv[2:]]
data = url + "".join(k + v for k, v in sorted(pairs))
print(base64.b64encode(hmac.new(os.environ["TW_AUTH"].encode(), data.encode(), hashlib.sha1).digest()).decode())
PY
}

# ── STEP 2..n: the lead's SMS turns (journeys J4/J5/J6) ──────────────────────
# Simulates Twilio delivering an inbound SMS from LEAD_PHONE to our number.
reply() {
  local TEXT="$1"
  [ -z "$TEXT" ] && { echo 'usage: reply "message text"'; return 1; }
  export TW_AUTH; TW_AUTH="$(_auth_token)" || return 1
  local URL="$API/v1/webhook/twilio"
  local SID="SM$(date +%s)$RANDOM"
  local SIG; SIG=$(_twilio_sig "$URL" "Body=${TEXT}" "From=${LEAD_PHONE}" "MessageSid=${SID}" "To=${TWILIO_NUMBER}")
  curl -sS -i -X POST "$URL" \
    -H "content-type: application/x-www-form-urlencoded" \
    -H "X-Twilio-Signature: $SIG" \
    --data-urlencode "Body=${TEXT}" --data-urlencode "From=${LEAD_PHONE}" \
    --data-urlencode "MessageSid=${SID}" --data-urlencode "To=${TWILIO_NUMBER}" | head -1
  echo ">> sent as lead: \"$TEXT\" — watch $LEAD_PHONE for the AI's answer"
}

# ── Missed call (journey J7 / TC-7.01): initial voice webhook, then hang up ──
missed_call() {
  export TW_AUTH; TW_AUTH="$(_auth_token)" || return 1
  local URL="$API/v1/webhook/twilio/voice"
  local SID="CA$(date +%s)$RANDOM"
  local SIG; SIG=$(_twilio_sig "$URL" "CallSid=${SID}" "CallStatus=ringing" "Direction=inbound" "From=${LEAD_PHONE}" "To=${TWILIO_NUMBER}")
  curl -sS -i -X POST "$URL" \
    -H "content-type: application/x-www-form-urlencoded" \
    -H "X-Twilio-Signature: $SIG" --data-urlencode "CallSid=$SID" \
    --data-urlencode "CallStatus=ringing" --data-urlencode "Direction=inbound" \
    --data-urlencode "From=$LEAD_PHONE" --data-urlencode "To=$TWILIO_NUMBER" | head -1
  echo ">> missed call simulated ($SID) — text-back should hit $LEAD_PHONE <60s"
  echo "   (real-phone variant: call $TWILIO_NUMBER from $LEAD_PHONE and hang up)"
}

# ── Verify persisted state for this lead ─────────────────────────────────────
verify() {
  echo "── LEAD + CONV + APPT rows for $LEAD_PHONE ──"
  aws dynamodb query --table-name "$TABLE" --region "$REGION" \
    --key-condition-expression "PK = :pk" \
    --expression-attribute-values '{":pk":{"S":"TEAM#'"$TEAM_ID"'#LEAD"}}' \
    --query 'Items[?contains(SK.S, `'"$LEAD_PHONE"'`)].{SK:SK.S,status:routing_status.S}' --output table
  echo "── recent AI lambda activity ──"
  aws logs tail /aws/lambda/leadpulse-dev-ai --since 10m --region "$REGION" --format short | tail -15
}

echo "loaded: inject_lead | reply \"...\" | missed_call | verify   (TEAM=$TEAM_ID, lead=$LEAD_PHONE)"
