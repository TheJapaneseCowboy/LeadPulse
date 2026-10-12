/**
 * module.register() hooks: resolve the AWS SDK v3 packages and `twilio` to the
 * in-memory fakes so a Lambda handler's index.mjs loads with no node_modules
 * and no network. Activate from a test file BEFORE importing the handler:
 *
 *   import { register } from "node:module";
 *   register("./_helpers/register_fakes.mjs", import.meta.url);
 *   const { handler } = await import("../lambda_src/ai/index.mjs");
 *
 * Only bare specifiers are redirected; relative imports inside lambda_src are
 * untouched, so the handler's own modules (sms_provider, model_call, …) are
 * the real ones.
 */
const AWS_FAKE    = new URL("./fake_aws_sdk.mjs", import.meta.url).href;
const TWILIO_FAKE = new URL("./fake_twilio.mjs", import.meta.url).href;
const STRIPE_FAKE = new URL("./fake_stripe.mjs", import.meta.url).href;

export async function resolve(specifier, context, nextResolve) {
  if (specifier.startsWith("@aws-sdk/")) return { url: AWS_FAKE, shortCircuit: true };
  if (specifier === "twilio")            return { url: TWILIO_FAKE, shortCircuit: true };
  if (specifier === "stripe")            return { url: STRIPE_FAKE, shortCircuit: true };
  return nextResolve(specifier, context);
}
