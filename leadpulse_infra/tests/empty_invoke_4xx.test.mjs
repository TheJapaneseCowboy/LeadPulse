/**
 * Empty / malformed direct invokes must answer 400, not throw.
 *
 * The cold-start sweep (cicd/gates/cold_start_sweep.mjs) invokes every Lambda
 * with an empty event and marks any FunctionError as a failure. fub_oauth_init
 * and fub_api_setup used to throw on a missing team_id / user_email, which
 * also made an async (Event) invoke retry a permanently bad payload. Runs the
 * REAL handlers against the in-memory fakes.
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { fake, resetFake, rows } from "./_helpers/fake_aws_sdk.mjs";

register("./_helpers/register_fakes.mjs", import.meta.url);

process.env.TABLE_NAME     = "leadpulse-test-master";
process.env.SECRET_CRM_FUB = "leadpulse/test/crm/fub";
process.env.SECRET_RESEND  = "leadpulse/test/resend";

const oauthInit = await import("../lambda_src/fub_oauth_init/index.mjs");
const apiSetup  = await import("../lambda_src/fub_api_setup/index.mjs");

const BAD_EVENTS = [
  ["undefined event", undefined],
  ["empty object", {}],
  ["team_id only", { team_id: "TEAM-aaaaaaaaaaaaaaaaaaaaaaaa" }],
  ["user_email only", { user_email: "broker@example.com" }],
];

let fetches = [];
globalThis.fetch = async (url) => {
  fetches.push(String(url));
  if (String(url).includes("resend")) return { ok: true, status: 200, json: async () => ({ id: "mail" }) };
  throw new Error(`unexpected fetch ${url}`);
};

function setup() {
  resetFake(); fetches = [];
  fake.secrets.set(process.env.SECRET_CRM_FUB, { oauth_client_id: "fub-client" });
  fake.secrets.set(process.env.SECRET_RESEND, { api_key: "re_test" });
}

for (const [name, handler] of [["fub_oauth_init", oauthInit.handler], ["fub_api_setup", apiSetup.handler]]) {
  test(`${name}: ${BAD_EVENTS.map(([l]) => l).join(" / ")} → 400, nothing sent, nothing written`, async () => {
    setup();
    const quiet = mock.method(console, "error", () => {});
    const quietLog = mock.method(console, "log", () => {});
    try {
      for (const [label, ev] of BAD_EVENTS) {
        const res = await handler(ev); // must not throw
        assert.equal(res?.statusCode, 400, `${name} ${label}: statusCode`);
        assert.equal(JSON.parse(res.body).error, "team_id and user_email are required", `${name} ${label}: body`);
      }
      assert.deepEqual(fetches, [], `${name}: no mail attempted`);
      assert.equal(rows(process.env.TABLE_NAME).length, 0, `${name}: no STATE# row written`);
    } finally { quiet.mock.restore(); quietLog.mock.restore(); }
  });
}

test("fub_oauth_init: a complete direct invoke still mints state and sends the welcome mail", async () => {
  setup();
  const quietLog = mock.method(console, "log", () => {});
  try {
    const res = await oauthInit.handler({ team_id: "TEAM-aaaaaaaaaaaaaaaaaaaaaaaa", user_email: "broker@example.com", user_name: "Pat" });
    assert.equal(res.statusCode, 200);
    assert.equal(JSON.parse(res.body).message, "welcome email sent");
    assert.equal(fetches.filter((u) => u.includes("resend")).length, 1, "one Resend call");
    assert.equal(rows(process.env.TABLE_NAME, (r) => String(r.PK).startsWith("STATE#")).length, 1, "one STATE# row");
  } finally { quietLog.mock.restore(); }
});

test("fub_api_setup: a complete direct invoke still sends the setup mail", async () => {
  setup();
  const quietLog = mock.method(console, "log", () => {});
  try {
    const res = await apiSetup.handler({ team_id: "TEAM-aaaaaaaaaaaaaaaaaaaaaaaa", user_email: "broker@example.com", user_name: "Pat" });
    assert.equal(res.statusCode, 200);
    assert.equal(fetches.filter((u) => u.includes("resend")).length, 1, "one Resend call");
  } finally { quietLog.mock.restore(); }
});
