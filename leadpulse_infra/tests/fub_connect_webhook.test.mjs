import { test } from "node:test";
import assert from "node:assert/strict";
import {
  apiBaseFromRedirect, buildWebhookUrl, buildWebhookRegistration,
} from "../lambda_src/fub_oauth_callback/webhook.mjs";

test("apiBaseFromRedirect: strips the OAuth callback path", () => {
  assert.equal(
    apiBaseFromRedirect("https://api.dev.appointmentturn.com/v1/crm/fub/oauth/redirect"),
    "https://api.dev.appointmentturn.com"
  );
  assert.equal(
    apiBaseFromRedirect("https://api.appointmentturn.com/v1/crm/fub/oauth/redirect?x=1"),
    "https://api.appointmentturn.com"
  );
});

test("buildWebhookUrl: per-tenant receiver URL", () => {
  assert.equal(
    buildWebhookUrl("https://api.dev.appointmentturn.com", "team-9"),
    "https://api.dev.appointmentturn.com/v1/webhook/fub/team-9"
  );
  // trailing slash on base is tolerated
  assert.equal(
    buildWebhookUrl("https://api.dev.appointmentturn.com/", "team-9"),
    "https://api.dev.appointmentturn.com/v1/webhook/fub/team-9"
  );
});

test("buildWebhookRegistration: event + url body", () => {
  const body = JSON.parse(buildWebhookRegistration({ event: "peopleCreated", url: "https://x/y" }));
  assert.equal(body.event, "peopleCreated");
  assert.equal(body.url, "https://x/y");
});
