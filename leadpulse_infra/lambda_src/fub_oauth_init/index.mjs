/**
 * ─────────────────────────────────────────────────────────────────────────────
 *  FUB OAUTH INIT  —  lambda_src/fub_oauth_init/index.mjs
 * ─────────────────────────────────────────────────────────────────────────────
 *  Invoked Lambda-to-Lambda by stripe_webhook after a successful checkout.
 *  NOT exposed via API Gateway.
 *
 *  Responsibilities:
 *    1. Mint an opaque CSRF `state` value (32 random bytes, hex).
 *    2. Store a dedicated STATE#<state> item mapping → team_id, with a DynamoDB
 *       TTL (`ttl` attribute) so it auto-expires. State is NEVER embedded in the
 *       value sent to FUB beyond the opaque token itself (fixes the prior
 *       state="token#teamId" design which was both broken and tamper-prone).
 *    3. Build the FUB authorize URL using FUB's *verified* parameters:
 *         host  : app.followupboss.com/oauth/authorize   (no "2")
 *         params: response_type=auth_code (NOT "code"), client_id, redirect_uri,
 *                 state, prompt=login
 *       No `scope` param — FUB's authorize spec does not define one.
 *    4. Send ONE merged welcome email: OAuth is the primary CTA; a single
 *       fallback line links to the API-key tutorial.
 *
 *  Payload (from stripe_webhook):
 *    { team_id, user_email, user_name }
 * ─────────────────────────────────────────────────────────────────────────────
 */
import { randomBytes } from "crypto";
import { DynamoDBClient, PutItemCommand } from "@aws-sdk/client-dynamodb";
import { SESClient, SendEmailCommand } from "@aws-sdk/client-ses";
import { SecretsManagerClient, GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";

const ddb = new DynamoDBClient({});
const ses = new SESClient({});
const sm  = new SecretsManagerClient({});

const TABLE_NAME       = process.env.TABLE_NAME || "leadpulse-dev-master";
const SECRET_CRM_FUB   = process.env.SECRET_CRM_FUB || "leadpulse/crm/followupboss";
const EMAIL_FROM       = process.env.SES_FROM_ADDRESS || "support@appointmentturn.com";
const REDIRECT_URI     = process.env.FUB_OAUTH_REDIRECT_URI || "https://api.appointmentturn.com/v1/crm/fub/oauth/redirect";
const TUTORIAL_URL     = "https://appointmentturn.com/tutorials/fub-api-key.html";
const STATE_TTL_SECONDS = 20 * 60;  // 20 minutes

// Brand tokens (match marketing site)
const BRAND_ORANGE = "#ff5a2c";
const BRAND_INK    = "#15161b";

export const handler = async (event) => {
  const { team_id, user_email, user_name } = event || {};

  if (!team_id || !user_email) {
    console.error("[FUB OAuth Init] Missing team_id or user_email", { team_id, has_email: !!user_email });
    throw new Error("team_id and user_email are required");
  }

  console.log(`[FUB OAuth Init] team_id=${team_id} email=${user_email}`);

  // 1. FUB client_id (public — safe to place in a URL the user clicks)
  const secretResp = await sm.send(new GetSecretValueCommand({ SecretId: SECRET_CRM_FUB }));
  const { oauth_client_id } = JSON.parse(secretResp.SecretString || "{}");
  if (!oauth_client_id) throw new Error("FUB oauth_client_id not configured");

  // 2. Opaque state + dedicated TTL item (STATE#<state> → team_id)
  const state    = randomBytes(32).toString("hex");
  const nowS     = Math.floor(Date.now() / 1000);
  const ttl      = nowS + STATE_TTL_SECONDS;

  await ddb.send(new PutItemCommand({
    TableName: TABLE_NAME,
    Item: {
      PK:         { S: `STATE#${state}` },
      SK:         { S: "FUB_OAUTH" },
      team_id:    { S: team_id },
      user_email: { S: user_email },
      created_at: { N: String(nowS) },
      expires_at: { N: String(ttl) },   // uses the table's existing TTL attribute
    },
    ConditionExpression: "attribute_not_exists(PK)",
  }));

  // 3. Authorize URL (verified params)
  const params = new URLSearchParams({
    response_type: "auth_code",
    client_id:     oauth_client_id,
    redirect_uri:  REDIRECT_URI,
    state:         state,
    prompt:        "login",
  });
  const oauthUrl = `https://app.followupboss.com/oauth/authorize?${params.toString()}`;

  // 4. Merged welcome email — OAuth primary, API-key fallback as one line
  const safeName = (user_name || "there").replace(/[<>]/g, "");
  const html = `
<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;background:#f4f4f6;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:${BRAND_INK};">
  <div style="max-width:560px;margin:0 auto;padding:32px 24px;">
    <div style="background:#fff;border-radius:14px;padding:36px 32px;box-shadow:0 2px 12px rgba(20,22,27,.06);">
      <h1 style="font-size:22px;line-height:1.25;margin:0 0 8px;">Welcome to AppointmentTurn, ${safeName}.</h1>
      <p style="font-size:15px;line-height:1.6;color:#3a3b42;margin:0 0 24px;">
        One step left: connect your Follow Up Boss account so AppointmentTurn can
        sync leads and book appointments automatically.
      </p>

      <!-- PRIMARY CTA — OAuth -->
      <table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 8px;">
        <tr><td style="border-radius:10px;background:${BRAND_ORANGE};">
          <a href="${oauthUrl}"
             style="display:inline-block;padding:15px 30px;font-size:16px;font-weight:700;color:#fff;text-decoration:none;border-radius:10px;">
            Connect Follow Up Boss
          </a>
        </td></tr>
      </table>
      <p style="font-size:12.5px;color:#8a8b92;margin:8px 0 24px;">
        Secure one-click connection. This link expires in 20 minutes.
      </p>

      <hr style="border:none;border-top:1px solid #ececef;margin:0 0 16px;">

      <!-- FALLBACK — single line -->
      <p style="font-size:13.5px;line-height:1.6;color:#6a6b72;margin:0;">
        Prefer to connect with an API key instead?
        <a href="${TUTORIAL_URL}" style="color:${BRAND_ORANGE};text-decoration:underline;">See the tutorial</a>.
      </p>
    </div>

    <p style="font-size:12px;color:#9a9ba2;text-align:center;margin:20px 0 0;">
      Questions? Reply to this email or contact support@appointmentturn.com<br>
      If you didn't sign up for AppointmentTurn, you can ignore this message.
    </p>
  </div>
</body>
</html>`.trim();

  await ses.send(new SendEmailCommand({
    Source: EMAIL_FROM,
    Destination: { ToAddresses: [user_email] },
    Message: {
      Subject: { Data: "Connect Follow Up Boss to finish your AppointmentTurn setup" },
      Body: { Html: { Data: html } },
    },
  }));

  console.log(`[FUB OAuth Init] Welcome email sent to ${user_email} (state ${state.slice(0, 8)}…)`);
  return { statusCode: 200, body: JSON.stringify({ message: "OAuth welcome email sent", expires_at: ttl }) };
};
