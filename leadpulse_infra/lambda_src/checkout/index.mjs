import { SecretsManagerClient, GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";
import Stripe from "stripe";

const smClient = new SecretsManagerClient({ region: process.env.REGION || "us-east-1" });

let stripeClient;
let appConfig;

// Cache Stripe and Config
async function getResources() {
    if (stripeClient && appConfig) return { stripeClient, appConfig };

    // Fetch both secrets (You can store these as two separate secrets)
    const [stripeSecretRes, configRes] = await Promise.all([
        smClient.send(new GetSecretValueCommand({ SecretId: process.env.SECRET_STRIPE })),
        smClient.send(new GetSecretValueCommand({ SecretId: "leadpulse/stripe/prices" }))
    ]);

    const stripeKey = JSON.parse(stripeSecretRes.SecretString).secret_key;
    stripeClient = new Stripe(stripeKey, { apiVersion: "2023-10-16" });
    appConfig = JSON.parse(configRes.SecretString);

    return { stripeClient, appConfig };
}

export const handler = async (event) => {
    if (event.requestContext?.http?.method === 'OPTIONS') return { statusCode: 200, body: '' };

    try {
        const body = JSON.parse(event.body);
        const plan = body.plan?.toLowerCase(); // 'solo', 'team', 'brokerage'
        
        const { stripeClient, appConfig } = await getResources();
        
        // Map plan (solo) to secret key (PRICE_SOLO)
        const priceId = appConfig[plan?.toUpperCase() === 'SOLO' ? 'PRICE_SOLO' : 
                        plan?.toUpperCase() === 'TEAM' ? 'PRICE_TEAM' : 'PRICE_BROKERAGE'];

        if (!priceId) throw new Error("Price ID not found for plan: " + plan);

        const session = await stripeClient.checkout.sessions.create({
            payment_method_types: ['card'],
            line_items: [{ price: priceId, quantity: 1 }],
            mode: 'subscription',
            success_url: 'https://app.appointmentturn.com/dashboard?session_id={CHECKOUT_SESSION_ID}',
            cancel_url: 'https://appointmentturn.com/pricing',
        });

        return {
            statusCode: 200,
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ url: session.url })
        };
    } catch (err) {
        console.error("Checkout Error:", err);
        return { statusCode: 500, body: JSON.stringify({ error: err.message }) };
    }
};