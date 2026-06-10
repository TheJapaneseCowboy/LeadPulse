//TODO: NOT USED NOW - OAUTH takes priority. Needs to add this as fallback method. 
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { SESClient, SendEmailCommand } from '@aws-sdk/client-ses';

const ddb = new DynamoDBClient({});
const ses = new SESClient({});

const TABLE_NAME = process.env.TABLE_NAME || 'leadpulse_master';
const EMAIL_FROM = 'support@appointmentturn.com';
const DASHBOARD_URL = 'https://app.appointmentturn.com/dashboard/integrations/fub';

export const handler = async (event) => {
  const { team_id, user_email, user_name } = event;

  console.log(`[FUB Setup] team_id=${team_id}, email=${user_email}`);

  try {
    await ses.send(
      new SendEmailCommand({
        Source: EMAIL_FROM,
        Destination: { ToAddresses: [user_email] },
        Message: {
          Subject: { Data: 'Connect Follow Up Boss to LeadPulse AI' },
          Body: {
            Html: {
              Data: `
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
              `,
            },
          },
        },
      })
    );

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
