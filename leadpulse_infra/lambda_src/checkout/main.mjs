import { SecretsManagerClient, GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";
import Stripe from "stripe";

// Initialize the AWS Secrets Manager Client
const smClient = new SecretsManagerClient({ region: process.env.REGION || "us-east-1" });
let stripe;

// Fetch secret at cold start and cache it
async function getStripeClient() {
    if (stripe) return stripe;
    
    try {
        const command = new GetSecretValueCommand({ SecretId: process.env.SECRET_STRIPE });
        const response = await smClient.send(command);
        const secret = JSON.parse(response.SecretString);
        
        // Assumes your secret JSON has a key named "secret_key"
        stripe = new Stripe(secret.secret_key, { apiVersion: "2023-10-16" });
        return stripe;
    } catch (err) {
        console.error("Failed to fetch Stripe secret from Secrets Manager:", err);
        throw err;
    }
}

export const handler = async (event) => {
    // 1. Handle CORS Preflight (if API Gateway isn't handling it automatically)
    if (event.requestContext && event.requestContext.http?.method === 'OPTIONS') {
        return { statusCode: 200, body: '' };
    }

    try {
        // 2. Parse the incoming JSON body from the frontend
        if (!event.body) {
            return { statusCode: 400, body: JSON.stringify({ error: "Missing request body" }) };
        }
        
        const body = JSON.parse(event.body);
        const plan = body.plan ? body.plan.toLowerCase() : null;

        // 3. Map the frontend "plan" string to your Terraform Environment Variables
        let priceId;
        switch (plan) {
            case 'solo':
                priceId = process.env.PRICE_SOLO;
                break;
            case 'team':
                priceId = process.env.PRICE_TEAM;
                break;
            case 'brokerage':
                priceId = process.env.PRICE_BROKERAGE;
                break;
            default:
                return { 
                    statusCode: 400, 
                    body: JSON.stringify({ error: `Invalid or missing plan parameter: ${plan}` }) 
                };
        }

        // 4. Initialize Stripe and create the session
        const stripeClient = await getStripeClient();
        
        const session = await stripeClient.checkout.sessions.create({
            payment_method_types: ['card'],
            line_items: [{
                price: priceId,
                quantity: 1,
            }],
            mode: 'subscription',
            // {CHECKOUT_SESSION_ID} is a special Stripe macro that injects the real ID on redirect
            success_url: 'https://app.appointmentturn.com/dashboard?session_id={CHECKOUT_SESSION_ID}',
            cancel_url: 'https://appointmentturn.com/pricing',
        });

        // 5. Return the dynamic URL back to the frontend
        return {
            statusCode: 200,
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ url: session.url })
        };

    } catch (error) {
        console.error("Stripe Checkout Error:", error);
        return {
            statusCode: 500,
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ error: "Internal server error creating checkout session" })
        };
    }
};
