# Elgato Key Light → Google Home on Cloudflare

A secure, single-owner Google Home cloud-to-cloud integration for an Elgato Key Light. Everything runs in your own Cloudflare account: one Worker handles OAuth and smart home fulfillment, a D1 database stores hashed tokens, and a Workers VPC Service reaches the light over an outbound-only Cloudflare Tunnel. Report State keeps Google Home's device tile in sync with the physical light.

No Google Cloud Function, no fake OAuth, no third-party JavaScript, and no mDNS/local fulfillment setup.

## How it works

```
Google Home app / Google Assistant
        │  HTTPS  (OAuth 2.0 + smart home intents)
        ▼
https://keylight.<your-domain>          Cloudflare Worker (this repo)
        │  env.KEYLIGHT.fetch()         Workers VPC Service (pinned to <light-ip>:9123)
        ▼
Cloudflare Tunnel  ◄── cloudflared on your LAN (outbound QUIC only)
        ▼
Elgato Key Light   http://<light-ip>:9123/elgato/lights
```

The Worker also calls Google's HomeGraph API (`devices:reportStateAndNotification`) after commands so the Google Home app and Assistant keep the real state.

## What this replaces

The old community workaround used a fake OAuth redirect (`...?code=1` through a URL shortener), a public Cloud Function that accepted unauthenticated requests, and a Local Home SDK app loaded from someone else's GitHub Pages account.

| Old setup | This rebuild |
| --- | --- |
| No real authentication; static token; fulfillment never checked it. | Real OAuth 2.0 authorization code flow. The consent page is behind Cloudflare Access (email OTP / SSO / MFA). Client ID + secret are verified; codes are single-use and expire in 10 minutes. |
| Tokens were not validated on every request. | Access tokens are opaque, expire in 1 hour, are stored only as SHA-256 hashes, and every fulfillment request validates one. Refresh tokens are stored hashed and revocable. |
| Third-party JavaScript ran on Google devices via Local Home SDK. | No local fulfillment, no scan configs, no third-party code. The Worker talks to the light through your own tunnel. |
| Public Cloud Function; light discoverable via mDNS. | The light is never exposed to the internet. `cloudflared` makes outbound-only connections, and the VPC Service is pinned to one IP and port. |
| Placeholder client secret, URL shortener dependency. | Random 256-bit secret stored as a Worker secret; no URL shorteners. |

## Before you start

- **Check your light model.** This works with the original **Key Light**, **Key Light Air**, and **Key Light Mini**, whose local API is plain HTTP on port 9123. A **Key Light Air MK.2** (2026) uses mutual TLS + WebSocket JSON-RPC on port 9123 and is **not** compatible with this code.
- A **Cloudflare account** with a **domain on Cloudflare DNS** (needed for the Worker custom domain and Cloudflare Access). The free plan is enough.
- An **always-on device on the same LAN as the light** to run `cloudflared`: a Raspberry Pi, NAS, mini PC, Docker host, or a Mac that does not sleep. Without one, the Worker has no route to the light when that device is off.
- **Node.js 24+** (for Wrangler and the local tests) and a **Google account** with the Google Home app.
- About 30 minutes.

## Step 1 — Find the light and confirm its local API

From a machine on the same network:

```bash
# macOS: browse mDNS (Ctrl+C to stop). Linux: avahi-browse -r _elg._tcp
dns-sd -B _elg._tcp

# Replace with the light's IP
curl http://<LIGHT_IP>:9123/elgato/accessory-info
curl http://<LIGHT_IP>:9123/elgato/lights
```

You should see JSON like `{"numberOfLights":1,"lights":[{"on":1,"brightness":50,"temperature":200}]}`.

**Reserve this IP in your router's DHCP settings** for the light's MAC address. The VPC Service targets a fixed IP, so a changing DHCP lease will break control.

> The Key Light's local API has no authentication. That is a property of the hardware; keep the light on a trusted Wi-Fi/VLAN. This setup makes sure the internet cannot reach it.

## Step 2 — Cloudflare Tunnel + Workers VPC Service

This connects Cloudflare to your light without opening any inbound ports.

1. In the [Cloudflare dashboard](https://dash.cloudflare.com/), go to **Zero Trust → Workers VPC → Tunnels** (or `https://dash.cloudflare.com/?to=/:account/workers/vpc/tunnels`).
2. Select **Create**, name the tunnel `keylight-tunnel`, and save.
3. Follow the dashboard instructions to install `cloudflared` on your always-on LAN device and run it as a service, for example:
   ```bash
   sudo cloudflared service install <TUNNEL_TOKEN>
   ```
   Requirements: `cloudflared` **2025.7.0 or newer**, using QUIC (outbound UDP 7844 allowed). The dashboard should show the tunnel as **Connected**.
4. Go to **Workers VPC → VPC Services → Create** and configure:
   - **Service name:** `keylight`
   - **Tunnel:** `keylight-tunnel`
   - **Type:** HTTP
   - **Host IPv4:** `<LIGHT_IP>`
   - **HTTP port:** `9123` (use only HTTP; the Worker calls `http://keylight/...`)
5. Create the service and copy its **Service ID** (a UUID). You will put it in `wrangler.jsonc`.

CLI alternative for step 4 (the tunnel itself is easiest to create in the dashboard):

```bash
npx wrangler vpc service create keylight \
  --type http \
  --tunnel-id <TUNNEL_ID> \
  --ipv4 <LIGHT_IP> \
  --http-port 9123
```

## Step 3 — Create the Google Home project and integration

Do this now so you have the **Project ID** needed by the Worker.

1. Open the [Google Home Developer Console](https://console.home.google.com/) and select **Create project**. Name it something like `Key Light`. Copy the **Project ID** shown under the project name (looks like `my-keylight-2ab12`).
2. Select **Add a Cloud-to-cloud integration** → **Next: Develop** → **Next: Setup**.
3. Fill in:
   - **Integration name:** `Key Light` (appears in the Google Home app as `[test] Key Light`)
   - **Device type:** Light
   - **App icon:** upload `assets/icon-144.png` from this repo (144×144 PNG)
4. **Account Linking:**
   - **OAuth Client ID:** `https://oauth-redirect.googleusercontent.com/r/<PROJECT_ID>`
   - **Client Secret:** generate one now and keep it handy for Step 4:
     ```bash
     openssl rand -hex 32
     ```
   - **Authorization URL:** `https://keylight.<your-domain>/oauth/authorize`
   - **Token URL:** `https://keylight.<your-domain>/oauth/token`
   - **Scope(s):** `email` (optional; press **Add scope**)
   - **Have Google transmit Client ID and secret via HTTP basic auth header:** leave **unchecked**
5. **Cloud fulfillment URL:** `https://keylight.<your-domain>/smarthome`
6. **Local fulfillment:** leave **off**. Do not add test URLs or scan configurations.
7. **App Flip:** leave off. Select **Save**. The integration is now in **Draft** status.

## Step 4 — Configure and deploy the Worker

From this repo:

```bash
npm install

# 1. Create the D1 database and copy the database_id from the output
npx wrangler d1 create keylight-auth
```

Edit `wrangler.jsonc` and replace every placeholder:

- `routes[0].pattern`: `keylight.<your-domain>` (a hostname on a zone in your Cloudflare account; Cloudflare creates the DNS record on deploy)
- `vars.GOOGLE_CLIENT_ID` and `vars.GOOGLE_REDIRECT_URI`: both set to `https://oauth-redirect.googleusercontent.com/r/<PROJECT_ID>` (the same value as the OAuth Client ID in Step 3)
- `d1_databases[0].database_id`: the ID from `wrangler d1 create`
- `vpc_services[0].service_id`: the VPC Service ID from Step 2
- `vars.DEVICE_NAME`: what Google Home should call the light (default `Key Light`)

Keep `workers_dev: false` and `preview_urls: false`: they stop the Worker from being reachable on hostnames that are not covered by Cloudflare Access.

Then apply the schema, deploy, and set the secret:

```bash
# 2. Create the tables
npx wrangler d1 execute keylight-auth --file=schema.sql --remote

# 3. Deploy
npx wrangler deploy

# 4. Store the Client Secret from Step 3 as a Worker secret (paste when prompted)
npx wrangler secret put GOOGLE_CLIENT_SECRET
```

Verify:

```bash
curl https://keylight.<your-domain>/health
# → {"ok":true}
```

## Step 5 — Protect the consent page with Cloudflare Access

Only `/oauth/authorize` should require a human login. Google's servers call `/oauth/token` and `/smarthome` directly and authenticate with the client secret / access tokens.

1. In the Cloudflare dashboard go to **Zero Trust → Access controls → Applications → Add an application → Self-hosted and private**.
2. **Add public hostname:**
   - **Domain:** `keylight.<your-domain>`
   - **Path:** `oauth/authorize` (the dashboard may show it with a leading slash)
3. **Access policies:** create an **Allow** policy with **Include → Emails** set to your email address (or **Cloudflare account members**).
4. **Identity providers:** **One-Time PIN** is the most reliable inside the Google Home app's in-app browser. Google SSO also works; if it misbehaves during linking, switch to One-Time PIN.
5. Set a **Session Duration** (for example 1 week) and save.
6. Verify:
   ```bash
   # Public health check: 200 without a login
   curl -s https://keylight.<your-domain>/health

   # Protected path: redirects to Cloudflare Access (302), not the consent page
   curl -sI https://keylight.<your-domain>/oauth/authorize | head -5
   ```
   Opening `https://keylight.<your-domain>/oauth/authorize` in a browser should ask for Access login, then show **"Invalid request — Unknown OAuth client"** because no Google parameters were supplied. That 400 is expected and proves both layers are working.

> Do **not** put the whole hostname behind Access, and do not protect `/oauth/token` or `/smarthome`. If you do, Google cannot complete account linking or send commands.

## Step 6 — Enable Report State (so Google Home shows the real state)

Without Report State, commands still work, but the Google Home app paints the tile optimistically and then snaps back to its cached state (often showing **Off**) a second or two later. To fix that, the Worker pushes state to Google Home Graph after every command and query.

1. Enable the **HomeGraph API** in the Google Cloud project that backs your Developer Console project:
   - Open `https://console.cloud.google.com/apis/library/homegraph.googleapis.com?project=<PROJECT_ID>` and click **Enable**.
2. Go to **IAM & Admin → Service Accounts → Create service account**:
   - Name: `keylight-report-state`
   - Grant role: **Service Account Token Creator**
   - Finish creating it.
3. Open the service account → **Keys → Add key → Create new key → JSON**. A JSON key file downloads. Keep it private; do not commit it.
4. Upload the key as a Worker secret (replace the path with your downloaded file):
   ```bash
   cat ~/Downloads/<your-key-file>.json | npx wrangler secret put GOOGLE_SERVICE_ACCOUNT
   ```
5. Make Google re-run `SYNC` so it sees `willReportState: true`:
   - Unlink and relink `[test] Key Light` in the Google Home app, **or** say "Hey Google, sync my devices", **or** call the HomeGraph `devices:requestSync` API for `agentUserId` `elgato-keylight-owner`.

Check `npx wrangler tail` after a command: you should see `report_state_ok` log lines. If the secret is missing, the Worker still works but reports `willReportState: false` and the Google Home tile may snap back.

## Step 7 — Enable test mode and link in Google Home

1. In the Google Home Developer Console go to **Cloud-to-cloud → Test** and select **Test** for the integration. This puts it in test mode for your account; you do not need to submit or pass certification.
   - The **Unlinked Action** page is expected at this point. It just means you have not linked the integration to your Google account yet.
2. In the **Google Home app**: **Devices → + Add → Works with Google Home** (may be labelled **Link app**) → search for **`[test] Key Light`** and select it.
3. A browser opens:
   - Sign in through **Cloudflare Access** (one-time code or Google).
   - You see **"Allow Google to control your Key Light?"** with *"By signing in, you are authorizing Google to control your devices."*
   - Select **Allow and link**.
4. Google redirects back and the light appears. Assign it to a room.
5. Test it:
   - "Hey Google, turn on the key light"
   - "Hey Google, turn off the key light"
   - "Hey Google, set the key light to 50%"
   - "Hey Google, set the key light to warm white" or "set the key light to 4000 kelvin"
   - Or use the toggle, brightness, and color temperature controls in the Google Home app. The tile should stay in sync with the light.

If something fails, run `npx wrangler tail` in another terminal to watch requests arrive (the code logs intents, payloads, and status codes, never tokens or secrets).

## Step 8 — Retire the old setup

If you previously used the fake-OAuth / Local Home SDK guide:

- In the Google Home app, unlink the old integration and remove any old Key Light device tiles. Keep only the `[test]` device from this integration.
- Delete the old Google Cloud Function (or the whole old Google Cloud project). Check that its public URL no longer responds.
- Delete the old tinyurl link if you control it, and check [Google account connections](https://myaccount.google.com/connections) for any leftover old app link.

## Security model and day-2 operations

- **Access control:** `/oauth/authorize` is gated by Cloudflare Access and checked again in code (`ctx.access`). If someone reaches the Worker through any other hostname, `ctx.access` is absent and the request is rejected.
- **OAuth:** the token endpoint fails closed if the client ID or secret is missing, rejects empty credentials, and checks the client secret with a constant-time comparison. Request bodies are capped at 8 KB before parsing, and the optional `TOKEN_RATE_LIMITER` binding limits `/oauth/token` to 20 requests per minute per client IP. Authorization codes are single-use and expire in 10 minutes. Access tokens are opaque random 256-bit values, expire after 1 hour, and are stored only as SHA-256 hashes in D1. Refresh tokens are also stored hashed and never expire unless revoked.
- **Fulfillment:** every `/smarthome` request must carry a valid, unexpired Bearer token. Anything else gets `401`.
- **Report State:** the Google service account private key is stored only as the Worker secret `GOOGLE_SERVICE_ACCOUNT`. The Worker exchanges a short-lived signed JWT for a HomeGraph access token and never logs the key.
- **Revoking access:** unlinking in the Google Home app sends `DISCONNECT`, which deletes every token in D1. You can also do it manually:
  ```bash
  npx wrangler d1 execute keylight-auth --remote --command "DELETE FROM access_tokens"
  npx wrangler d1 execute keylight-auth --remote --command "DELETE FROM refresh_tokens"
  ```
- **Rotating the OAuth client secret:** generate a new `openssl rand -hex 32`, run `npx wrangler secret put GOOGLE_CLIENT_SECRET`, update **Client Secret** in the Developer Console and save, then unlink and relink in the Google Home app.
- **Rotating the service account key:** create a new JSON key in Google Cloud, upload it with `npx wrangler secret put GOOGLE_SERVICE_ACCOUNT`, then delete the old key.
- **Logs:** `npx wrangler tail` (observability is enabled in `wrangler.jsonc`). Application code does not log request headers, tokens, or secrets. Smart home payloads (device IDs, commands, states) are logged for debugging.
- **The light itself:** its local HTTP API is unauthenticated by design. Keep it on a trusted network. The tunnel is outbound-only and the VPC Service only routes to the one configured IP and port.
- **Known limitations:**
  - Single-owner integration (one Google account / household). Unlinking revokes all tokens.
  - External changes (for example, using the Elgato app) are reflected in Google Home the next time Google queries the Worker; Report State is sent after every query and command.
  - Test-mode integrations sometimes stop syncing after roughly 30 days on Google's side. Unlinking and relinking in the Google Home app fixes it.
  - Workers VPC is in beta and free. If it ever changes, the fallback is a normal Cloudflare Tunnel public hostname for the light protected by a Cloudflare Access service token, with the Worker sending the service-token headers.

## Troubleshooting

| Symptom | Things to check |
| --- | --- |
| Test page shows **Unlinked Action** | Expected until you link in the Google Home app. Add `[test] Key Light` under Works with Google Home. |
| `[test] Key Light` is not listed in Google Home | Use the same Google account as the Developer Console. Save the integration, open **Cloud-to-cloud → Test** and click **Test** once, then restart the Google Home app and search for `Key Light`. |
| Linking fails with "Could not update the setting" | Run `npx wrangler tail`. Check `/oauth/token` returns 200, `/smarthome` `SYNC` returns 200, `GOOGLE_CLIENT_SECRET` matches the console exactly, and `GOOGLE_CLIENT_ID` / `GOOGLE_REDIRECT_URI` contain the right Project ID. |
| Access login loop, or "Access required" after signing in | The Access application must be hostname `keylight.<your-domain>` with path `oauth/authorize`. Open the custom domain, not a `workers.dev` hostname. Make sure `/oauth/token` and `/smarthome` are not protected by Access. |
| Google SSO fails in the Google Home app browser | Change the Access identity provider to **One-Time PIN** and retry linking. |
| Device shows offline / "can't reach the key light" | On the tunnel host, `curl http://<LIGHT_IP>:9123/elgato/lights` must work. Check the tunnel is connected, `cloudflared` is 2025.7.0+, outbound UDP 7844 is allowed, the light's IP has not changed (DHCP reservation), and the VPC Service is HTTP port 9123 with the right IP. |
| Commands work, but the Google Home tile snaps back to **Off** after 1–2 seconds | Report State is not active. Confirm `GOOGLE_SERVICE_ACCOUNT` is set, HomeGraph API is enabled, the service account key is valid, and Google has re-synced so `SYNC` returns `willReportState: true`. Check `wrangler tail` for `report_state_ok` vs `report_state_error`. |
| Commands work in one place but the light changes without hitting the Worker | An old integration is still linked and controlling the same light (for example through Local Home SDK). Unlink the old provider and remove its old device tiles. |
| Works for a few weeks, then "Unable to sync" | Test-mode expiry on Google's side. Unlink and relink the `[test]` integration. |
| `wrangler deploy` complains about an ID | Replace the `REPLACE_WITH_...` placeholders in `wrangler.jsonc`. |
| `no such table` in logs | Apply the schema: `npx wrangler d1 execute keylight-auth --file=schema.sql --remote`. |
| `report_state_token_error` or `report_state_error` in logs | Check the service account JSON is for the same project as `<PROJECT_ID>`, the HomeGraph API is enabled, the key has not been revoked, and the Worker's clock is correct. |

## Project layout

```
src/index.ts        Worker routes: /oauth/authorize, /oauth/token, /smarthome, /health
src/oauth.ts        OAuth 2.0 authorization code + refresh token endpoints
src/smarthome.ts    SYNC, QUERY, EXECUTE, DISCONNECT fulfillment
src/report-state.ts HomeGraph Report State via a Google service account
src/keylight.ts     Elgato local API client and mired/Kelvin conversions
src/html.ts         Consent and error pages
src/crypto.ts       Random tokens, SHA-256 hashing, constant-time compare
src/constants.ts    Device ID and agent user ID
src/types.ts        Binding and environment types
schema.sql          D1 tables
wrangler.jsonc      Worker, D1, VPC Service, rate limit, custom domain configuration
test/               End-to-end tests with a fake light and in-memory SQLite
scripts/            Icon generator
assets/icon-144.png App icon for the Google Home Developer Console
```

Run the checks locally (no Cloudflare account needed):

```bash
npm run check   # TypeScript typecheck + 19 tests
```
