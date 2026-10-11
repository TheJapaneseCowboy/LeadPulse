/**
 * ─────────────────────────────────────────────────────────────────────────────
 *  FUB OAUTH INIT  —  lambda_src/fub_oauth_init/index.mjs   (Phase 3.1)
 * ─────────────────────────────────────────────────────────────────────────────
 *  Two entry points, one Lambda:
 *
 *  A) DIRECT INVOKE (from stripe_webhook): { team_id, user_email, user_name }
 *     → mints state, stores STATE# item, sends the WELCOME EMAIL.
 *     Email order (per product): dashboard/login CTA FIRST, FUB OAuth SECOND,
 *     API-key tutorial as a one-line fallback.
 *
 *  B) HTTP START (GET /v1/crm/fub/oauth/start, JWT-authed): the dashboard's
 *     "Connect Follow Up Boss" button. Reads team_id + email from the authorizer
 *     context, mints state, stores STATE# item, and 302-redirects the browser
 *     straight to FUB's authorize URL. No email.
 *
 *  The state-minting + authorize-URL logic is identical for both paths, so the
 *  existing fub_oauth_callback works unchanged.
 * ─────────────────────────────────────────────────────────────────────────────
 */
import { randomBytes } from "crypto";
import { DynamoDBClient, PutItemCommand } from "@aws-sdk/client-dynamodb";
import { buildMailPayload, sendMail } from "./mailer.mjs"; // Resend (SES prod access denied)
import { SecretsManagerClient, GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";

const ddb = new DynamoDBClient({});
const sm  = new SecretsManagerClient({});

const TABLE_NAME       = process.env.TABLE_NAME || "leadpulse-dev-master";
const SECRET_CRM_FUB   = process.env.SECRET_CRM_FUB || "leadpulse/crm/followupboss";
const EMAIL_FROM       = "AppointmentTurn <support@appointmentturn.com>";
const SECRET_RESEND    = process.env.SECRET_RESEND || "leadpulse/resend/main";
async function resendKey() {
  try {
    const raw = (await sm.send(new GetSecretValueCommand({ SecretId: SECRET_RESEND }))).SecretString || "{}";
    return JSON.parse(raw).api_key ?? null;
  } catch { return null; }
}
const REDIRECT_URI     = process.env.FUB_OAUTH_REDIRECT_URI || "https://api.appointmentturn.com/v1/crm/fub/oauth/redirect";
const TUTORIAL_URL     = "https://appointmentturn.com/tutorials/fub-api-key.html";
const DASHBOARD_URL    = "https://app.appointmentturn.com/dashboard";
const STATE_TTL_SECONDS = 20 * 60;  // 20 minutes

const BRAND_ORANGE = "#ff5a2c";
const BRAND_INK    = "#15161b";

// ── Shared: read FUB client_id, mint state, write STATE# item, build URL ──────
async function mintAuthorizeUrl(teamId, userEmail) {
  const secretResp = await sm.send(new GetSecretValueCommand({ SecretId: SECRET_CRM_FUB }));
  const { oauth_client_id } = JSON.parse(secretResp.SecretString || "{}");
  if (!oauth_client_id) throw new Error("FUB oauth_client_id not configured");

  const state = randomBytes(32).toString("hex");
  const nowS  = Math.floor(Date.now() / 1000);
  const ttl   = nowS + STATE_TTL_SECONDS;

  await ddb.send(new PutItemCommand({
    TableName: TABLE_NAME,
    Item: {
      PK:         { S: `STATE#${state}` },
      SK:         { S: "FUB_OAUTH" },
      team_id:    { S: teamId },
      user_email: { S: userEmail || "broker" },
      created_at: { N: String(nowS) },
      expires_at: { N: String(ttl) },
    },
    ConditionExpression: "attribute_not_exists(PK)",
  }));

  const params = new URLSearchParams({
    response_type: "auth_code",
    client_id:     oauth_client_id,
    redirect_uri:  REDIRECT_URI,
    state,
    prompt:        "login",
  });
  return { url: `https://app.followupboss.com/oauth/authorize?${params.toString()}`, state, ttl };
}

// ── B) HTTP START — 302 redirect to FUB ──────────────────────────────────────
async function startHandler(event) {
  const claims = event.requestContext?.authorizer?.lambda ?? {};
  const teamId = claims.team_id;
  const email  = claims.email;

  if (!teamId) {
    return { statusCode: 403, headers: { "content-type": "application/json" }, body: JSON.stringify({ error: "no tenant context" }) };
  }

  try {
    const { url, state } = await mintAuthorizeUrl(teamId, email);
    console.log(`[FUB OAuth Start] team_id=${teamId} state=${state.slice(0, 8)}…`);
    return { statusCode: 302, headers: { Location: url } };
  } catch (err) {
    console.error("[FUB OAuth Start] failed:", err.message);
    // Bounce back to the dashboard with an error the page can show.
    return { statusCode: 302, headers: { Location: `${DASHBOARD_URL}?fub_error=server_error` } };
  }
}

// ── A) DIRECT INVOKE — welcome email ──────────────────────────────────────────
async function emailHandler(event) {
  const { team_id, user_email, user_name } = event || {};
  if (!team_id || !user_email) {
    // Bad input is permanent: answer 400 instead of throwing so an async
    // (Event) invoke is not retried and the cold-start sweep sees a clean exit.
    console.error("[FUB OAuth Init] Missing team_id or user_email", { team_id, has_email: !!user_email });
    return { statusCode: 400, body: JSON.stringify({ error: "team_id and user_email are required" }) };
  }

  console.log(`[FUB OAuth Init] team_id=${team_id} email=${user_email}`);

  const { url: oauthUrl, state, ttl } = await mintAuthorizeUrl(team_id, user_email);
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
        Your account is live. Start by signing in to your dashboard — then connect
        Follow Up Boss so AppointmentTurn can sync leads and book appointments.
      </p>

      <!-- PRIMARY CTA — sign in to the dashboard -->
      <table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 8px;">
        <tr><td style="border-radius:10px;background:${BRAND_ORANGE};">
          <a href="${DASHBOARD_URL}"
             style="display:inline-block;padding:15px 30px;font-size:16px;font-weight:700;color:#fff;text-decoration:none;border-radius:10px;">
            Sign in to your dashboard
          </a>
        </td></tr>
      </table>
      <p style="font-size:12.5px;color:#8a8b92;margin:8px 0 24px;">
        Sign in with Google, a passkey, or email — then connect your CRM from the dashboard.
      </p>

      <hr style="border:none;border-top:1px solid #ececef;margin:0 0 16px;">

      <!-- SECONDARY — connect FUB now (works without signing in first) -->
      <p style="font-size:14px;line-height:1.6;color:#3a3b42;margin:0 0 6px;">
        In a hurry? You can connect Follow Up Boss right now:
      </p>
      <p style="margin:0 0 16px;">
        <a href="${oauthUrl}" style="color:${BRAND_ORANGE};font-weight:600;text-decoration:underline;">
          Connect Follow Up Boss
        </a>
        <span style="font-size:12px;color:#8a8b92;"> — link expires in 20 minutes.</span>
      </p>

      <!-- FALLBACK — API key -->
      <p style="font-size:13px;line-height:1.6;color:#6a6b72;margin:0;">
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

  const mailRes = await sendMail(
    buildMailPayload({ to: user_email, subject: "Sign in to AppointmentTurn and connect Follow Up Boss", html, from: EMAIL_FROM }),
    await resendKey(),
  );
  if (!mailRes.ok) throw new Error(`welcome email failed: ${mailRes.error}`);

  console.log(`[FUB OAuth Init] Welcome email sent to ${user_email} (state ${state.slice(0, 8)}…)`);
  return { statusCode: 200, body: JSON.stringify({ message: "welcome email sent", expires_at: ttl }) };
}

export const handler = async (event) => {
  // API Gateway events carry requestContext; direct invokes do not.
  if (event?.requestContext) return startHandler(event);
  return emailHandler(event);
};
