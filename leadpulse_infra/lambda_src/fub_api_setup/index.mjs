//TODO: NOT USED NOW - OAUTH takes priority. Needs to add this as fallback method. 
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { SecretsManagerClient, GetSecretValueCommand } from '@aws-sdk/client-secrets-manager';
import { buildMailPayload, sendMail } from './mailer.mjs'; // Resend (SES prod access denied)

const ddb = new DynamoDBClient({});

const TABLE_NAME = process.env.TABLE_NAME || 'leadpulse_master';
const EMAIL_FROM = 'AppointmentTurn <support@appointmentturn.com>';
const sm = new SecretsManagerClient({});
async function resendKey() {
  try {
    const raw = (await sm.send(new GetSecretValueCommand({ SecretId: process.env.SECRET_RESEND || 'leadpulse/resend/main' }))).SecretString || '{}';
    return JSON.parse(raw).api_key ?? null;
  } catch { return null; }
}
const DASHBOARD_URL = 'https://app.appointmentturn.com/dashboard/integrations/fub';

export const handler = async (event) => {
  const { team_id, user_email, user_name } = event || {};
  if (!team_id || !user_email) {
    // Bad input is permanent: answer 400 instead of letting buildMailPayload
    // throw, so an async invoke is not retried and the cold-start sweep passes.
    console.error('[FUB Setup] Missing team_id or user_email', { team_id, has_email: !!user_email });
    return { statusCode: 400, body: JSON.stringify({ error: 'team_id and user_email are required' }) };
  }

  console.log(`[FUB Setup] team_id=${team_id}, email=${user_email}`);

  try {
    const html = `
<html>
  <body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; line-height: 1.6; color: #333;">
    <h2>Welcome to LeadPulse AI, ${user_name}!</h2>
    
    <p>To connect your Follow Up Boss account, you'll need your <strong>FUB API Key</strong>.</p>
    
    <h3>Get Your API Key:</h3>
    <ol>
      <li>Log in to Follow Up Boss</li>
      <li>Go to <strong>Settings → API Settings</strong></li>
      <li>Look for <strong>API Keys</strong> section</li>
      <li>Copy your API Key (starts with <code>fka_</code>)</li>
    </ol>
    
    <h3>Add to LeadPulse:</h3>
    <p>
      <a href="${DASHBOARD_URL}" style="background-color: #ff5a2c; color: white; padding: 12px 24px; text-decoration: none; border-radius: 4px; display: inline-block; font-weight: bold;">
        Go to Dashboard
      </a>
    </p>
    
    <p>Then:</p>
    <ol>
      <li>Click <strong>Integrations</strong></li>
      <li>Find <strong>Follow Up Boss</strong></li>
      <li>Paste your API Key</li>
      <li>Click <strong>Save</strong></li>
    </ol>
    
    <p style="color: #888; font-size: 12px; margin-top: 30px;">
      Questions? Reply to this email or contact support@appointmentturn.com
    </p>
  </body>
</html>
              `;
    const mailRes = await sendMail(
      buildMailPayload({ to: user_email, subject: 'Connect Follow Up Boss to LeadPulse AI', html, from: EMAIL_FROM }),
      await resendKey(),
    );
    if (!mailRes.ok) throw new Error(`setup email failed: ${mailRes.error}`);

    console.log(`[FUB Setup] Email sent to ${user_email}`);

    return {
      statusCode: 200,
      body: JSON.stringify({ message: 'Setup email sent' }),
    };
  } catch (error) {
    console.error('[FUB Setup] Error:', error);
    throw error;
  }
};
