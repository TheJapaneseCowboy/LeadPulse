/**
 * PRE-TOKEN GENERATION LAMBDA (V2_0) — Cognito trigger
 * Copies custom:team_id and custom:role from user attributes into
 * both the access token and ID token so the Lambda authorizer and
 * dashboard Lambda can read them on every API call.
 */
export const handler = async (event) => {
  const attrs   = event.request?.userAttributes ?? {};
  const teamId  = attrs["custom:team_id"];
  const role    = attrs["custom:role"];

  if (teamId && role) {
    event.response = {
      claimsAndScopeOverrideDetails: {
        accessTokenGeneration: {
          claimsToAddOrOverride: { tenant_id: teamId, role },
        },
        idTokenGeneration: {
          claimsToAddOrOverride: { tenant_id: teamId, role },
        },
      },
    };
  }
  // If tenant_id is missing: no claim added → authorizer returns 403 → fail closed (Law 5).
  return event;
};
