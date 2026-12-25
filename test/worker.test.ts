import assert from "node:assert/strict";
import { test } from "node:test";
import worker from "../src/index.ts";
import { kelvinToMired, MAX_KELVIN, MAX_MIRED, miredToKelvin, MIN_KELVIN, MIN_MIRED } from "../src/keylight.ts";
import type { Env, ExecutionContextLike } from "../src/types.ts";
import {
  createFakeLight,
  createTestContext,
  createTestEnv,
  TEST_CLIENT_ID,
  TEST_CLIENT_SECRET,
  TEST_OWNER_EMAIL,
} from "./helpers.ts";

const BASE = "https://keylight.example.com";

function authorizeUrl(overrides: Record<string, string> = {}): string {
  const url = new URL(`${BASE}/oauth/authorize`);
  const params: Record<string, string> = {
    client_id: TEST_CLIENT_ID,
    redirect_uri: TEST_CLIENT_ID,
    response_type: "code",
    state: "google-state-123",
    scope: "email",
    ...overrides,
  };
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return url.toString();
}

async function requestToken(
  env: Env,
  body: Record<string, string>,
  headers: Record<string, string> = {},
): Promise<Response> {
  return worker.fetch(
    new Request(`${BASE}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", ...headers },
      body: new URLSearchParams(body),
    }),
    env,
    createTestContext(),
  );
}

async function linkAccount(
  env: Env,
  ctx: ExecutionContextLike = createTestContext(),
): Promise<{ access_token: string; refresh_token: string; expires_in: number; token_type: string }> {
  const page = await worker.fetch(new Request(authorizeUrl()), env, ctx);
  assert.equal(page.status, 200);
  const html = await page.text();
  const requestId = /name="request_id" value="([^"]+)"/.exec(html)?.[1];
  assert.ok(requestId, "consent page should contain a request_id");

  const consent = await worker.fetch(
    new Request(`${BASE}/oauth/authorize`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ request_id: requestId, decision: "allow" }),
    }),
    env,
    ctx,
  );
  assert.equal(consent.status, 302);
  const location = new URL(consent.headers.get("Location") ?? "");
  assert.equal(location.searchParams.get("state"), "google-state-123");
  const code = location.searchParams.get("code");
  assert.ok(code, "redirect should include an authorization code");

  const tokenResponse = await requestToken(env, {
    client_id: TEST_CLIENT_ID,
    client_secret: TEST_CLIENT_SECRET,
    grant_type: "authorization_code",
    code,
    redirect_uri: TEST_CLIENT_ID,
  });
  assert.equal(tokenResponse.status, 200);
  return (await tokenResponse.json()) as {
    access_token: string;
    refresh_token: string;
    expires_in: number;
    token_type: string;
  };
}

async function callSmartHome(
  env: Env,
  accessToken: string | null,
  body: unknown,
): Promise<Response> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (accessToken !== null) headers.Authorization = `Bearer ${accessToken}`;
  return worker.fetch(
    new Request(`${BASE}/smarthome`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    }),
    env,
    createTestContext(),
  );
}

test("authorize endpoint requires Cloudflare Access", async () => {
  const env = createTestEnv();
  const response = await worker.fetch(new Request(authorizeUrl()), env, {});
  assert.equal(response.status, 403);
  const text = await response.text();
  assert.match(text, /Access required/);
});

test("authorize endpoint rejects an unknown client or redirect URI", async () => {
  const env = createTestEnv();
  const ctx = createTestContext();

  const badClient = await worker.fetch(
    new Request(authorizeUrl({ client_id: "https://evil.example/client" })),
    env,
    ctx,
  );
  assert.equal(badClient.status, 400);

  const badRedirect = await worker.fetch(
    new Request(authorizeUrl({ redirect_uri: "https://evil.example/callback" })),
    env,
    ctx,
  );
  assert.equal(badRedirect.status, 400);
});

test("authorize endpoint renders the consent page with the required statement", async () => {
  const env = createTestEnv();
  const response = await worker.fetch(new Request(authorizeUrl()), env, createTestContext());
  assert.equal(response.status, 200);
  assert.match(response.headers.get("Content-Security-Policy") ?? "", /frame-ancestors 'none'/);
  const html = await response.text();
  assert.match(html, /By signing in, you are authorizing Google to control your devices\./);
  assert.match(html, /Elgato Key Light/);
  assert.ok(html.includes(TEST_OWNER_EMAIL));
  assert.match(html, /policies\.google\.com\/privacy/);
});

test("OAuth code exchange issues opaque tokens, is single-use, and refresh works", async () => {
  const env = createTestEnv();

  // Do the first half of the flow manually so the code can be replayed.
  const page = await worker.fetch(new Request(authorizeUrl()), env, createTestContext());
  const requestId = /name="request_id" value="([^"]+)"/.exec(await page.text())?.[1];
  assert.ok(requestId);

  const consent = await worker.fetch(
    new Request(`${BASE}/oauth/authorize`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ request_id: requestId, decision: "allow" }),
    }),
    env,
    createTestContext(),
  );
  assert.equal(consent.status, 302);
  const redirect = new URL(consent.headers.get("Location") ?? "");
  assert.equal(redirect.origin + redirect.pathname, TEST_CLIENT_ID);
  assert.equal(redirect.searchParams.get("state"), "google-state-123");
  const code = redirect.searchParams.get("code");
  assert.ok(code);

  // Replaying the same consent form is rejected.
  const replayConsent = await worker.fetch(
    new Request(`${BASE}/oauth/authorize`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ request_id: requestId, decision: "allow" }),
    }),
    env,
    createTestContext(),
  );
  assert.equal(replayConsent.status, 400);

  // Wrong client secret.
  const wrongSecret = await requestToken(env, {
    client_id: TEST_CLIENT_ID,
    client_secret: "wrong-secret",
    grant_type: "authorization_code",
    code,
    redirect_uri: TEST_CLIENT_ID,
  });
  assert.equal(wrongSecret.status, 401);
  assert.deepEqual(await wrongSecret.json(), { error: "invalid_client" });

  // Correct exchange.
  const tokenResponse = await requestToken(env, {
    client_id: TEST_CLIENT_ID,
    client_secret: TEST_CLIENT_SECRET,
    grant_type: "authorization_code",
    code,
    redirect_uri: TEST_CLIENT_ID,
  });
  assert.equal(tokenResponse.status, 200);
  assert.equal(tokenResponse.headers.get("Cache-Control"), "no-store");
  const tokens = (await tokenResponse.json()) as {
    token_type: string;
    access_token: string;
    refresh_token: string;
    expires_in: number;
  };
  assert.equal(tokens.token_type, "Bearer");
  assert.equal(tokens.expires_in, 3600);
  assert.ok(tokens.access_token.length >= 40);
  assert.ok(tokens.refresh_token.length >= 40);
  assert.ok(!tokens.access_token.includes("."), "access token should be opaque, not a JWT");
  assert.notEqual(tokens.access_token, tokens.refresh_token);

  // Replaying the authorization code fails.
  const replayCode = await requestToken(env, {
    client_id: TEST_CLIENT_ID,
    client_secret: TEST_CLIENT_SECRET,
    grant_type: "authorization_code",
    code,
    redirect_uri: TEST_CLIENT_ID,
  });
  assert.equal(replayCode.status, 400);
  assert.deepEqual(await replayCode.json(), { error: "invalid_grant" });

  // Refresh token issues a new access token.
  const refreshResponse = await requestToken(env, {
    client_id: TEST_CLIENT_ID,
    client_secret: TEST_CLIENT_SECRET,
    grant_type: "refresh_token",
    refresh_token: tokens.refresh_token,
  });
  assert.equal(refreshResponse.status, 200);
  const refreshed = (await refreshResponse.json()) as {
    token_type: string;
    access_token: string;
    expires_in: number;
  };
  assert.equal(refreshed.token_type, "Bearer");
  assert.equal(refreshed.expires_in, 3600);
  assert.notEqual(refreshed.access_token, tokens.access_token);

  // Invalid refresh token.
  const badRefresh = await requestToken(env, {
    client_id: TEST_CLIENT_ID,
    client_secret: TEST_CLIENT_SECRET,
    grant_type: "refresh_token",
    refresh_token: "not-a-real-refresh-token",
  });
  assert.equal(badRefresh.status, 400);
  assert.deepEqual(await badRefresh.json(), { error: "invalid_grant" });
});

test("denying consent redirects back to Google with access_denied", async () => {
  const env = createTestEnv();
  const ctx = createTestContext();
  const page = await worker.fetch(new Request(authorizeUrl()), env, ctx);
  const requestId = /name="request_id" value="([^"]+)"/.exec(await page.text())?.[1];
  assert.ok(requestId);

  const denied = await worker.fetch(
    new Request(`${BASE}/oauth/authorize`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ request_id: requestId, decision: "deny" }),
    }),
    env,
    ctx,
  );
  assert.equal(denied.status, 302);
  const location = new URL(denied.headers.get("Location") ?? "");
  assert.equal(location.searchParams.get("error"), "access_denied");
  assert.equal(location.searchParams.get("state"), "google-state-123");
});

test("token endpoint fails closed when client credentials are not configured", async () => {
  const base = createTestEnv();

  for (const override of [
    { GOOGLE_CLIENT_SECRET: "" },
    { GOOGLE_CLIENT_ID: "" },
  ] as Array<Partial<Env>>) {
    const env: Env = { ...base, ...override };
    const response = await requestToken(env, {
      client_id: override.GOOGLE_CLIENT_ID === "" ? "" : TEST_CLIENT_ID,
      client_secret: override.GOOGLE_CLIENT_SECRET === "" ? "" : TEST_CLIENT_SECRET,
      grant_type: "refresh_token",
      refresh_token: "anything",
    });
    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), { error: "server_error" });
  }

  // With credentials configured, empty presented values are rejected.
  const emptyCredentials = await requestToken(base, {
    client_id: "",
    client_secret: "",
    grant_type: "refresh_token",
    refresh_token: "anything",
  });
  assert.equal(emptyCredentials.status, 401);
  assert.deepEqual(await emptyCredentials.json(), { error: "invalid_client" });
});

test("token endpoint rejects oversized request bodies before parsing", async () => {
  const env = createTestEnv();
  const response = await requestToken(env, {
    client_id: TEST_CLIENT_ID,
    client_secret: TEST_CLIENT_SECRET,
    grant_type: "refresh_token",
    refresh_token: "a".repeat(9000),
  });
  assert.equal(response.status, 413);
  assert.deepEqual(await response.json(), {
    error: "invalid_request",
    error_description: "Request body too large",
  });
});

test("token endpoint returns 429 when the rate limiter rejects a request", async () => {
  let seenKey = "";
  const env: Env = {
    ...createTestEnv(),
    TOKEN_RATE_LIMITER: {
      async limit({ key }) {
        seenKey = key;
        return { success: false };
      },
    },
  };
  const response = await requestToken(
    env,
    {
      client_id: TEST_CLIENT_ID,
      client_secret: TEST_CLIENT_SECRET,
      grant_type: "refresh_token",
      refresh_token: "anything",
    },
    { "CF-Connecting-IP": "203.0.113.9" },
  );
  assert.equal(response.status, 429);
  assert.deepEqual(await response.json(), {
    error: "invalid_request",
    error_description: "Rate limit exceeded",
  });
  assert.equal(seenKey, "token:203.0.113.9");
});

test("smart home fulfillment rejects missing or invalid access tokens", async () => {
  const env = createTestEnv();
  const body = { requestId: "r1", inputs: [{ intent: "action.devices.SYNC" }] };

  const missing = await callSmartHome(env, null, body);
  assert.equal(missing.status, 401);

  const invalid = await callSmartHome(env, "not-a-token", body);
  assert.equal(invalid.status, 401);
});

test("SYNC returns the Key Light with OnOff, Brightness, and ColorSetting", async () => {
  const env = createTestEnv();
  const tokens = await linkAccount(env);
  const response = await callSmartHome(env, tokens.access_token, {
    requestId: "req-sync",
    inputs: [{ intent: "action.devices.SYNC" }],
  });
  assert.equal(response.status, 200);
  const body = (await response.json()) as {
    requestId: string;
    payload: { agentUserId: string; devices: Array<Record<string, any>> };
  };
  assert.equal(body.requestId, "req-sync");
  assert.ok(body.payload.agentUserId);
  assert.equal(body.payload.devices.length, 1);
  const device = body.payload.devices[0];
  assert.equal(device.id, "keylight-1");
  assert.equal(device.type, "action.devices.types.LIGHT");
  assert.deepEqual(device.traits, [
    "action.devices.traits.OnOff",
    "action.devices.traits.Brightness",
    "action.devices.traits.ColorSetting",
  ]);
  assert.equal(device.willReportState, false);
  assert.deepEqual(device.attributes.colorTemperatureRange, {
    temperatureMinK: 2900,
    temperatureMaxK: 7000,
  });
  assert.equal(device.otherDeviceIds, undefined);
});

test("SYNC reports willReportState true when a service account is configured", async () => {
  const env: Env = {
    ...createTestEnv(),
    GOOGLE_SERVICE_ACCOUNT: JSON.stringify({
      client_email: "report-state@example.iam.gserviceaccount.com",
      private_key: "unused-in-this-test",
    }),
  };
  const tokens = await linkAccount(env);
  const response = await callSmartHome(env, tokens.access_token, {
    requestId: "req-sync-report-state",
    inputs: [{ intent: "action.devices.SYNC" }],
  });
  const body = (await response.json()) as {
    payload: { devices: Array<{ willReportState: boolean }> };
  };
  assert.equal(body.payload.devices[0].willReportState, true);
});

test("QUERY reads the current light state", async () => {
  const light = createFakeLight({ on: 1, brightness: 42, temperature: 250 });
  const env = createTestEnv(light);
  const tokens = await linkAccount(env);

  const response = await callSmartHome(env, tokens.access_token, {
    requestId: "req-query",
    inputs: [
      {
        intent: "action.devices.QUERY",
        payload: { devices: [{ id: "keylight-1" }] },
      },
    ],
  });
  assert.equal(response.status, 200);
  const body = (await response.json()) as { payload: { devices: Record<string, any> } };
  assert.deepEqual(body.payload.devices["keylight-1"], {
    on: true,
    online: true,
    brightness: 42,
    color: { temperatureK: 4000 },
    status: "SUCCESS",
  });
});

test("EXECUTE turns the light off and on", async () => {
  const light = createFakeLight({ on: 1, brightness: 55, temperature: 200 });
  const env = createTestEnv(light);
  const tokens = await linkAccount(env);

  const offResponse = await callSmartHome(env, tokens.access_token, {
    requestId: "req-off",
    inputs: [
      {
        intent: "action.devices.EXECUTE",
        payload: {
          commands: [
            {
              devices: [{ id: "keylight-1" }],
              execution: [{ command: "action.devices.commands.OnOff", params: { on: false } }],
            },
          ],
        },
      },
    ],
  });
  assert.equal(offResponse.status, 200);
  const offBody = (await offResponse.json()) as { payload: { commands: any[] } };
  assert.equal(offBody.payload.commands[0].status, "SUCCESS");
  assert.deepEqual(offBody.payload.commands[0].ids, ["keylight-1"]);
  assert.equal(offBody.payload.commands[0].states.on, false);
  assert.equal(offBody.payload.commands[0].states.online, true);
  assert.equal(light.state.on, 0);
  // Untouched fields are preserved.
  assert.equal(light.state.brightness, 55);
  assert.equal(light.state.temperature, 200);
});

test("EXECUTE sets brightness and color temperature in one command group", async () => {
  const light = createFakeLight({ on: 1, brightness: 10, temperature: 200 });
  const env = createTestEnv(light);
  const tokens = await linkAccount(env);

  const response = await callSmartHome(env, tokens.access_token, {
    requestId: "req-brightness",
    inputs: [
      {
        intent: "action.devices.EXECUTE",
        payload: {
          commands: [
            {
              devices: [{ id: "keylight-1" }],
              execution: [
                {
                  command: "action.devices.commands.BrightnessAbsolute",
                  params: { brightness: 80 },
                },
                {
                  command: "action.devices.commands.ColorAbsolute",
                  params: { color: { name: "soft white", temperature: 3000 } },
                },
              ],
            },
          ],
        },
      },
    ],
  });
  assert.equal(response.status, 200);
  const body = (await response.json()) as { payload: { commands: any[] } };
  const command = body.payload.commands[0];
  assert.equal(command.status, "SUCCESS");
  assert.equal(command.states.brightness, 80);
  assert.equal(command.states.on, true);
  assert.equal(light.state.brightness, 80);
  assert.equal(light.state.temperature, 333);
  assert.equal(command.states.color.temperatureK, miredToKelvin(333));
});

test("EXECUTE clamps out-of-range values and reports unsupported commands", async () => {
  const light = createFakeLight({ on: 1, brightness: 50, temperature: 200 });
  const env = createTestEnv(light);
  const tokens = await linkAccount(env);

  const clamped = await callSmartHome(env, tokens.access_token, {
    requestId: "req-clamp",
    inputs: [
      {
        intent: "action.devices.EXECUTE",
        payload: {
          commands: [
            {
              devices: [{ id: "keylight-1" }],
              execution: [
                {
                  command: "action.devices.commands.BrightnessAbsolute",
                  params: { brightness: 250 },
                },
                {
                  command: "action.devices.commands.ColorAbsolute",
                  params: { color: { temperature: 1000 } },
                },
              ],
            },
          ],
        },
      },
    ],
  });
  const clampedBody = (await clamped.json()) as { payload: { commands: any[] } };
  assert.equal(clampedBody.payload.commands[0].status, "SUCCESS");
  assert.equal(light.state.brightness, 100);
  assert.equal(light.state.temperature, MAX_MIRED);

  const unsupported = await callSmartHome(env, tokens.access_token, {
    requestId: "req-unsupported",
    inputs: [
      {
        intent: "action.devices.EXECUTE",
        payload: {
          commands: [
            {
              devices: [{ id: "keylight-1" }],
              execution: [
                { command: "action.devices.commands.ColorAbsolute", params: { color: { spectrumRGB: 255 } } },
              ],
            },
          ],
        },
      },
    ],
  });
  const unsupportedBody = (await unsupported.json()) as { payload: { commands: any[] } };
  assert.equal(unsupportedBody.payload.commands[0].status, "ERROR");
  assert.equal(unsupportedBody.payload.commands[0].errorCode, "functionNotSupported");
});

test("an unreachable light reports deviceOffline for QUERY and EXECUTE", async () => {
  const light = createFakeLight();
  const env = createTestEnv(light);
  const tokens = await linkAccount(env);
  light.setOnline(false);

  const query = await callSmartHome(env, tokens.access_token, {
    requestId: "req-q",
    inputs: [{ intent: "action.devices.QUERY", payload: { devices: [{ id: "keylight-1" }] } }],
  });
  const queryBody = (await query.json()) as { payload: { devices: Record<string, any> } };
  assert.equal(queryBody.payload.devices["keylight-1"].status, "ERROR");
  assert.equal(queryBody.payload.devices["keylight-1"].errorCode, "deviceOffline");

  const execute = await callSmartHome(env, tokens.access_token, {
    requestId: "req-e",
    inputs: [
      {
        intent: "action.devices.EXECUTE",
        payload: {
          commands: [
            {
              devices: [{ id: "keylight-1" }],
              execution: [{ command: "action.devices.commands.OnOff", params: { on: true } }],
            },
          ],
        },
      },
    ],
  });
  const executeBody = (await execute.json()) as { payload: { commands: any[] } };
  assert.equal(executeBody.payload.commands[0].status, "ERROR");
  assert.equal(executeBody.payload.commands[0].errorCode, "deviceOffline");
});

test("unknown device IDs return deviceNotFound", async () => {
  const env = createTestEnv();
  const tokens = await linkAccount(env);
  const response = await callSmartHome(env, tokens.access_token, {
    requestId: "req-unknown",
    inputs: [
      {
        intent: "action.devices.QUERY",
        payload: { devices: [{ id: "some-other-device" }] },
      },
    ],
  });
  const body = (await response.json()) as { payload: { devices: Record<string, any> } };
  assert.equal(body.payload.devices["some-other-device"].status, "ERROR");
  assert.equal(body.payload.devices["some-other-device"].errorCode, "deviceNotFound");
});

test("DISCONNECT revokes access and refresh tokens", async () => {
  const env = createTestEnv();
  const tokens = await linkAccount(env);

  const disconnect = await callSmartHome(env, tokens.access_token, {
    requestId: "req-disconnect",
    inputs: [{ intent: "action.devices.DISCONNECT" }],
  });
  assert.equal(disconnect.status, 200);

  const after = await callSmartHome(env, tokens.access_token, {
    requestId: "req-sync",
    inputs: [{ intent: "action.devices.SYNC" }],
  });
  assert.equal(after.status, 401);

  const refresh = await requestToken(env, {
    client_id: TEST_CLIENT_ID,
    client_secret: TEST_CLIENT_SECRET,
    grant_type: "refresh_token",
    refresh_token: tokens.refresh_token,
  });
  assert.equal(refresh.status, 400);
  assert.deepEqual(await refresh.json(), { error: "invalid_grant" });
});

test("color temperature conversions stay within the Key Light range", () => {
  assert.equal(miredToKelvin(MIN_MIRED), 6993);
  assert.equal(miredToKelvin(MAX_MIRED), 2907);
  assert.equal(miredToKelvin(200), 5000);
  assert.equal(kelvinToMired(MIN_KELVIN), MAX_MIRED);
  assert.equal(kelvinToMired(MAX_KELVIN), MIN_MIRED);
  assert.equal(kelvinToMired(3000), 333);
  assert.equal(kelvinToMired(5000), 200);
  assert.equal(kelvinToMired(99999), MIN_MIRED);
  assert.equal(kelvinToMired(1), MAX_MIRED);
});
