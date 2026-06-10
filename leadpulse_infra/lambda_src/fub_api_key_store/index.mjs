import { DynamoDBClient, UpdateItemCommand } from '@aws-sdk/client-dynamodb';
import { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from 'aws-lambda';

const ddb = new DynamoDBClient({});

const TABLE_NAME = process.env.TABLE_NAME || 'leadpulse_master';

interface StoreAPIKeyPayload {
  api_key: string;
}

export const handler = async (event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> => {
  try {
    // Extract team_id from authorizer context (set by Lambda authorizer)
    const teamId = event.requestContext?.authorizer?.claims?.['custom:team_id'];
    if (!teamId) {
      return {
        statusCode: 401,
        body: JSON.stringify({ error: 'Unauthorized' }),
      };
    }

    const body: StoreAPIKeyPayload = JSON.parse(event.body || '{}');
    const { api_key } = body;

    if (!api_key || !api_key.startsWith('fka_')) {
      return {
        statusCode: 400,
        body: JSON.stringify({ error: 'Invalid API key. Must start with fka_' }),
      };
    }

    console.log(`[FUB API Key Store] team_id=${teamId}, key_length=${api_key.length}`);

    // Store API key in DynamoDB
    await ddb.send(
      new UpdateItemCommand({
        TableName: TABLE_NAME,
        Key: {
          PK: { S: `TEAM#${teamId}` },
          SK: { S: 'METADATA' },
        },
        UpdateExpression: 'SET #fub = :fub, #updated = :t',
        ExpressionAttributeNames: {
          '#fub': 'fub_api_key',
          '#updated': 'updated_at',
        },
        ExpressionAttributeValues: {
          ':fub': { S: api_key },
          ':t': { N: String(Date.now()) },
        },
      })
    );

    console.log(`[FUB API Key Store] Stored for team ${teamId}`);

    return {
      statusCode: 200,
      body: JSON.stringify({
        message: 'FUB API key saved',
        connected: true,
      }),
    };
  } catch (error) {
    console.error('[FUB API Key Store] Error:', error);
    return {
      statusCode: 500,
      body: JSON.stringify({ error: 'Failed to save API key' }),
    };
  }
};

