import { AGENT_USER_ID, DEVICE_ID } from "./constants.ts";
import { stateToGoogle, type LightState } from "./keylight.ts";
import type { Env } from "./types.ts";

interface ServiceAccount {
  client_email?: string;
  private_key?: string;
  token_uri?: string;
}

let cachedToken: { accessToken: string; expiresAt: number } | null = null;

function base64UrlEncodeBytes(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlEncodeJson(value: unknown): string {
  return base64UrlEncodeBytes(new TextEncoder().encode(JSON.stringify(value)));
}

function pemToDer(pem: string): Uint8Array {
  const cleaned = pem
    .replace(/-----BEGIN PRIVATE KEY-----/g, "")
    .replace(/-----END PRIVATE KEY-----/g, "")
    .replace(/\s+/g, "");
  const binary = atob(cleaned);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function getAccessToken(env: Env): Promise<string | null> {
  if (!env.GOOGLE_SERVICE_ACCOUNT) return null;

  const now = Math.floor(Date.now() / 1000);
  if (cachedToken && cachedToken.expiresAt > now + 60) return cachedToken.accessToken;

  let account: ServiceAccount;
  try {
    account = JSON.parse(env.GOOGLE_SERVICE_ACCOUNT) as ServiceAccount;
  } catch {
    console.warn(JSON.stringify({ event: "report_state_config_error", reason: "invalid_json" }));
    return null;
  }
  if (!account.client_email || !account.private_key) {
    console.warn(JSON.stringify({ event: "report_state_config_error", reason: "missing_fields" }));
    return null;
  }

  const tokenUri = account.token_uri || "https://oauth2.googleapis.com/token";
  const header = { alg: "RS256", typ: "JWT" };
  const claims = {
    iss: account.client_email,
    scope: "https://www.googleapis.com/auth/homegraph",
    aud: tokenUri,
    iat: now,
    exp: now + 3600,
  };
  const unsigned = `${base64UrlEncodeJson(header)}.${base64UrlEncodeJson(claims)}`;

  const key = await crypto.subtle.importKey(
    "pkcs8",
    pemToDer(account.private_key),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    new TextEncoder().encode(unsigned),
  );
  const assertion = `${unsigned}.${base64UrlEncodeBytes(new Uint8Array(signature))}`;

  const response = await fetch(tokenUri, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }),
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) {
    console.warn(
      JSON.stringify({ event: "report_state_token_error", status: response.status }),
    );
    return null;
  }
  const data = (await response.json()) as { access_token?: string; expires_in?: number };
  if (!data.access_token) {
    console.warn(JSON.stringify({ event: "report_state_token_error", reason: "no_token" }));
    return null;
  }

  cachedToken = {
    accessToken: data.access_token,
    expiresAt: now + (data.expires_in ?? 3600),
  };
  return data.access_token;
}

/**
 * Push the light's current state to Google Home Graph so the Google Home app
 * and Assistant stay in sync. Does nothing when no service account is set.
 */
export async function reportState(
  env: Env,
  requestId: string,
  state: LightState,
): Promise<void> {
  try {
    const accessToken = await getAccessToken(env);
    if (!accessToken) return;

    const response = await fetch(
      "https://homegraph.googleapis.com/v1/devices:reportStateAndNotification",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          requestId,
          agentUserId: AGENT_USER_ID,
          payload: {
            devices: {
              states: {
                [DEVICE_ID]: stateToGoogle(state),
              },
            },
          },
        }),
        signal: AbortSignal.timeout(5000),
      },
    );
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      console.warn(
        JSON.stringify({
          event: "report_state_error",
          status: response.status,
          body: body.slice(0, 300),
        }),
      );
    } else {
      console.log(JSON.stringify({ event: "report_state_ok", requestId }));
    }
  } catch (error) {
    console.warn(
      JSON.stringify({
        event: "report_state_exception",
        error: error instanceof Error ? error.message : String(error),
      }),
    );
  }
}
