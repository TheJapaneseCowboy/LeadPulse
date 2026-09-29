/**
 * PRE-SIGN-UP LINKING TRIGGER — broker pool.
 *
 * Purpose (account-linking, prevents duplicates):
 *   When a broker who was admin-created at checkout signs in with Google for
 *   the first time, Cognito fires this trigger with triggerSource =
 *   "PreSignUp_ExternalProvider". We find the existing native user by email and
 *   link the Google identity to it via AdminLinkProviderForUser, so there is
 *   exactly ONE user carrying custom:team_id / custom:role.
 *
 * Security posture (checkout-first):
 *   If NO native user exists for the email, we THROW — blocking anyone who did
 *   not go through Stripe checkout from creating an account via Google. Paid
 *   product: accounts are minted only by the webhook, never self-serve.
 *
 * Native sign-ups (password / email-OTP / passkey) of an already-created user
 * are handled by Cognito directly and do not reach the external-provider path;
 * we auto-confirm them so the admin-created user can complete first sign-in.
 */
import {
  CognitoIdentityProviderClient,
  ListUsersCommand,
  AdminLinkProviderForUserCommand,
} from "@aws-sdk/client-cognito-identity-provider";

const cognito = new CognitoIdentityProviderClient({});

export const handler = async (event) => {
  const { triggerSource, userPoolId } = event;
  const email = (event.request?.userAttributes?.email || "").toLowerCase();

  // ── Native sign-up of a pre-created user: auto-confirm, let them proceed. ──
  if (triggerSource === "PreSignUp_SignUp" || triggerSource === "PreSignUp_AdminCreateUser") {
    event.response.autoConfirmUser = true;
    event.response.autoVerifyEmail = true;
    return event;
  }

  // ── External provider (Google) first sign-in: link to native user. ────────
  if (triggerSource === "PreSignUp_ExternalProvider") {
    if (!email) {
      throw new Error("Google account did not return an email; cannot link.");
    }

    // Find an existing NATIVE (non-federated) user with this email.
    const list = await cognito.send(
      new ListUsersCommand({
        UserPoolId: userPoolId,
        Filter: `email = "${email}"`,
        Limit: 5,
      })
    );

    // The federated user Cognito is about to create has Username like
    // "Google_<sub>". We want the native one (no "Google_" prefix).
    const nativeUser = (list.Users || []).find(
      (u) => u.Username && !u.Username.startsWith("Google_")
    );

    if (!nativeUser) {
      // No paid account for this email → block self-serve Google signups.
      throw new Error(
        "No AppointmentTurn account exists for this email. Purchase a plan first."
      );
    }

    // event.userName for an external provider is "<provider>_<sub>" — but the
    // provider prefix casing is NOT guaranteed ("google_117…" in practice),
    // while AdminLinkProviderForUser's ProviderName is case-sensitive and must
    // match the IdP as registered ("Google"). The old split("_") passed the
    // raw prefix through and threw InvalidParameterException on every attempt
    // (2026-09-29: Google login bounced back to the hosted UI; no link, no
    // orphan). Parse on the FIRST underscore and normalize the casing.
    const sep            = event.userName.indexOf("_");
    const rawProvider    = sep > 0 ? event.userName.slice(0, sep) : "";
    const providerUserId = sep > 0 ? event.userName.slice(sep + 1) : "";
    const providerName   = rawProvider.toLowerCase() === "google" ? "Google" : rawProvider;
    if (!providerName || !providerUserId) {
      throw new Error(`unparseable external username: ${event.userName}`);
    }

    try {
      await cognito.send(
        new AdminLinkProviderForUserCommand({
          UserPoolId: userPoolId,
          DestinationUser: {
            ProviderName: "Cognito",
            ProviderAttributeValue: nativeUser.Username,
          },
          SourceUser: {
            ProviderName: providerName,
            ProviderAttributeName: "Cognito_Subject",
            ProviderAttributeValue: providerUserId,
          },
        })
      );
      console.log(JSON.stringify({ level: "INFO", event: "GOOGLE_IDENTITY_LINKED", native: nativeUser.Username, ts: Date.now() }));
    } catch (err) {
      console.error(JSON.stringify({ level: "ERROR", event: "GOOGLE_LINK_FAILED", userName: event.userName, error: err.message, ts: Date.now() }));
      throw err;
    }

    // Do not auto-confirm the federated shell; the link routes the sign-in to
    // the native user, which already carries team_id / role.
    return event;
  }

  return event;
};
