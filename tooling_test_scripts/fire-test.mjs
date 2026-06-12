import crypto from "crypto";

// ⚠️ REPLACE THIS with your actual API Gateway URL (found in AWS Console -> API Gateway -> Stages)
const API_URL = "https://i6yroapva2.execute-api.us-east-1.amazonaws.com/v1/webhook/ingest/test-team-1";
const HMAC_SECRET = "super-secret-test-key";
const uniquePhone = `555010${Math.floor(Date.now() / 1000)}`;




const payload = {
    timestamp: Date.now(),
    nonce: crypto.randomUUID(),
    // Use the dynamic variables
    phone: uniquePhone, 
    name: `John Doe ${crypto.randomBytes(2).toString('hex')}`,
    email: `john.doe.${crypto.randomBytes(2).toString('hex')}@example.com`,
    source: "CLI Tracer Bullet",
    property_address: "123 Startup Ave",
    price: "$500,000",
    opted_in: true
};

// Generate the exact signature your Ingest Lambda expects
const bodyString = JSON.stringify(payload);
const signature = crypto.createHmac("sha256", HMAC_SECRET).update(bodyString).digest("hex");

console.log("🔥 Firing Tracer Bullet to:", API_URL);
console.log("📦 Signature:", signature);

try {
    const response = await fetch(API_URL, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            "x-webhook-signature": signature
        },
        body: bodyString
    });

    const responseText = await response.text();
    console.log(`\n✅ Status: ${response.status}`);
    console.log(`💬 Response: ${responseText}`);
} catch (err) {
    console.error("❌ Request Failed:", err.message);
}