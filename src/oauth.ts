import { constantTimeEqual, randomToken, sha256Hex } from "./crypto.ts";
import { consentPage, errorPage } from "./html.ts";
import type { Env, ExecutionContextLike } from "./types.ts";

const AUTH_REQUEST_TTL_SECONDS = 10 * 60;
const AUTH_CODE_TTL_SECONDS = 10 * 60;
const ACCESS_TOKEN_TTL_SECONDS = 60 * 60;
const SUBJECT_FALLBACK = "owner";

const HTML_HEADERS: Record<string, string> = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  "Content-Security-Policy":
    "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'self' https://oauth-redirect.googleusercontent.com https://oauth-redirect-sandbox.googleusercontent.com",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};

function html(body: string, status = 200): Response {
  return new Response(body, { status, headers: HTML_HEADERS });
}

function oauthJson(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      Pragma: "no-cache",
    },
  });
}

function redirect(location: string): Response {
  return new Response(null, {
    status: 302,
    headers: { Location: location, "Cache-Control": "no-store" },
  });
}

function invalidGrant(): Response {
  return oauthJson({ error: "invalid_grant" }, 400);
}

/**
 * Google's account-linking redirect URI has the form
 * https://oauth-redirect.googleusercontent.com/r/<project-id>.
 * Also accept the sandbox mirror for the same project.
 */
export function isAllowedRedirectUri(uri: string, env: Env): boolean {
  if (uri === env.GOOGLE_REDIRECT_URI) return true;
  const match = /^https:\/\/oauth-redirect\.googleusercontent\.com(\/r\/[A-Za-z0-9_-]+)$/.exec(
    env.GOOGLE_REDIRECT_URI,
  );
  return Boolean(
    match && uri === `https://oauth-redirect-sandbox.googleusercontent.com${match[1]}`,
  );
}

/**
 * GET  /oauth/authorize  - behind Cloudflare Access, shows the consent page.
 * POST /oauth/authorize  - handles the consent decision and redirects to Google.
 */
export async function handleAuthorize(
  request: Request,
  env: Env,
  ctx: ExecutionContextLike,
): Promise<Response> {
  // Cloudflare Access runs in front of this path. ctx.access is only present
  // when Access actually authenticated the request, including when the Worker
  // is reached through some other hostname that bypasses Access.
  const access = ctx?.access;
  if (!access) {
    return html(
      errorPage(
        "Access required",
        "This page is protected by Cloudflare Access. Open it through your Cloudflare-protected hostname and sign in first.",
      ),
      403,
    );
  }

  let email = SUBJECT_FALLBACK;
  try {
    const identity = await access.getIdentity();
    if (identity?.email) email = identity.email;
  } catch {
    // Keep the generic subject if identity lookup fails.
  }

  if (request.method === "GET") {
    const url = new URL(request.url);
    const clientId = url.searchParams.get("client_id") ?? "";
    const redirectUri = url.searchParams.get("redirect_uri") ?? "";
    const responseType = url.searchParams.get("response_type") ?? "";
    const state = url.searchParams.get("state") ?? "";
    const scope = url.searchParams.get("scope") ?? "";

    if (!(await constantTimeEqual(clientId, env.GOOGLE_CLIENT_ID))) {
      return html(errorPage("Invalid request", "Unknown OAuth client."), 400);
    }
    if (!isAllowedRedirectUri(redirectUri, env)) {
      return html(errorPage("Invalid request", "Unrecognized redirect URI."), 400);
    }
    if (responseType !== "code") {
      return html(errorPage("Invalid request", "Unsupported response_type."), 400);
    }
    if (!state) {
      return html(errorPage("Invalid request", "Missing state parameter."), 400);
    }

    const now = Math.floor(Date.now() / 1000);
    const requestId = randomToken(24);
    await env.DB.prepare(
      "INSERT INTO oauth_requests (id, client_id, redirect_uri, state, scope, subject, expires_at, used) VALUES (?, ?, ?, ?, ?, ?, ?, 0)",
    )
      .bind(requestId, clientId, redirectUri, state, scope, email, now + AUTH_REQUEST_TTL_SECONDS)
      .run();
    await env.DB.prepare("DELETE FROM oauth_requests WHERE expires_at < ?")
      .bind(now - 3600)
      .run();

    return html(
      consentPage({
        requestId,
        email,
        deviceName: env.DEVICE_NAME || "Key Light",
      }),
    );
  }

  if (request.method === "POST") {
    let form: FormData;
    try {
      form = await request.formData();
    } catch {
      return html(errorPage("Invalid request", "Malformed form submission."), 400);
    }
    const requestId = String(form.get("request_id") ?? "");
    const decision = String(form.get("decision") ?? "");
    if (!requestId) {
      return html(errorPage("Invalid request", "Missing request id."), 400);
    }

    const now = Math.floor(Date.now() / 1000);
    // Single-use: only the first POST for a pending request can flip used to 1.
    const consumed = await env.DB.prepare(
      "UPDATE oauth_requests SET used = 1 WHERE id = ? AND used = 0 AND expires_at > ?",
    )
      .bind(requestId, now)
      .run();
    if ((consumed.meta?.changes ?? 0) !== 1) {
      return html(
        errorPage(
          "Request expired",
          "This authorization request has expired or was already used. Return to the Google Home app and try linking again.",
        ),
        400,
      );
    }

    const pending = await env.DB.prepare(
      "SELECT client_id, redirect_uri, state, subject FROM oauth_requests WHERE id = ?",
    )
      .bind(requestId)
      .first<{ client_id: string; redirect_uri: string; state: string; subject: string }>();
    if (!pending) {
      return html(errorPage("Invalid request", "Authorization request not found."), 400);
    }

    const target = new URL(pending.redirect_uri);
    if (decision !== "allow") {
      target.searchParams.set("error", "access_denied");
      target.searchParams.set("state", pending.state);
      return redirect(target.toString());
    }

    const code = randomToken(32);
    const codeHash = await sha256Hex(code);
    await env.DB.prepare(
      "INSERT INTO oauth_codes (code_hash, client_id, redirect_uri, subject, expires_at, used) VALUES (?, ?, ?, ?, ?, 0)",
    )
      .bind(codeHash, pending.client_id, pending.redirect_uri, pending.subject, now + AUTH_CODE_TTL_SECONDS)
      .run();

    target.searchParams.set("code", code);
    target.searchParams.set("state", pending.state);
    return redirect(target.toString());
  }

  return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET, POST" } });
}

const MAX_TOKEN_BODY_BYTES = 8 * 1024;

class BodyTooLargeError extends Error {}

async function readBodyWithLimit(request: Request, maxBytes: number): Promise<Uint8Array> {
  const contentLength = request.headers.get("Content-Length");
  if (contentLength !== null) {
    const declared = Number(contentLength);
    if (Number.isFinite(declared) && declared > maxBytes) throw new BodyTooLargeError();
  }
  if (!request.body) return new Uint8Array(0);

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new BodyTooLargeError();
    }
    chunks.push(value);
  }

  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

async function readTokenParams(request: Request): Promise<URLSearchParams> {
  const bytes = await readBodyWithLimit(request, MAX_TOKEN_BODY_BYTES);
  const text = new TextDecoder().decode(bytes);
  const contentType = request.headers.get("Content-Type") ?? "";
  if (contentType.includes("application/json")) {
    const body = JSON.parse(text) as Record<string, unknown> | null;
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(body ?? {})) {
      if (typeof value === "string") params.set(key, value);
    }
    return params;
  }
  return new URLSearchParams(text);
}

/**
 * POST /oauth/token - server-to-server token endpoint used by Google.
 * Handles authorization_code and refresh_token grants.
 */
export async function handleToken(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST") {
    return new Response("Method Not Allowed", { status: 405, headers: { Allow: "POST" } });
  }

  // Fail closed if the Worker is missing its OAuth client configuration.
  if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) {
    console.warn(JSON.stringify({ event: "oauth_config_error" }));
    return oauthJson({ error: "server_error" }, 500);
  }

  // Bound unauthenticated work before reading or parsing the request body.
  if (env.TOKEN_RATE_LIMITER) {
    const source = request.headers.get("cf-connecting-ip") ?? "unknown";
    try {
      const { success } = await env.TOKEN_RATE_LIMITER.limit({ key: `token:${source}` });
      if (!success) {
        return oauthJson(
          { error: "invalid_request", error_description: "Rate limit exceeded" },
          429,
        );
      }
    } catch {
      console.warn(JSON.stringify({ event: "rate_limit_error" }));
    }
  }

  let params: URLSearchParams;
  try {
    params = await readTokenParams(request);
  } catch (error) {
    if (error instanceof BodyTooLargeError) {
      return oauthJson(
        { error: "invalid_request", error_description: "Request body too large" },
        413,
      );
    }
    return oauthJson({ error: "invalid_request" }, 400);
  }

  let clientId = params.get("client_id") ?? "";
  let clientSecret = params.get("client_secret") ?? "";

  // Google sends credentials in the body by default. Supporting HTTP Basic as
  // well costs nothing and makes the endpoint forgiving if that option is ever
  // enabled in the Developer Console.
  const authorization = request.headers.get("Authorization");
  if ((!clientId || !clientSecret) && authorization?.toLowerCase().startsWith("basic ")) {
    try {
      const decoded = atob(authorization.slice(6).trim());
      const separator = decoded.indexOf(":");
      if (separator >= 0) {
        clientId = decodeURIComponent(decoded.slice(0, separator));
        clientSecret = decodeURIComponent(decoded.slice(separator + 1));
      }
    } catch {
      // Fall through to the invalid_client response.
    }
  }

  const [clientIdOk, clientSecretOk] = await Promise.all([
    constantTimeEqual(clientId, env.GOOGLE_CLIENT_ID),
    constantTimeEqual(clientSecret, env.GOOGLE_CLIENT_SECRET),
  ]);
  if (!clientIdOk || !clientSecretOk) {
    return oauthJson({ error: "invalid_client" }, 401);
  }

  const grantType = params.get("grant_type") ?? "";
  const now = Math.floor(Date.now() / 1000);

  if (grantType === "authorization_code") {
    const code = params.get("code") ?? "";
    const redirectUri = params.get("redirect_uri") ?? "";
    if (!code || !redirectUri) return invalidGrant();

    const codeHash = await sha256Hex(code);
    // Single-use: consume the code atomically before looking at it.
    const consumed = await env.DB.prepare(
      "UPDATE oauth_codes SET used = 1 WHERE code_hash = ? AND used = 0 AND expires_at > ?",
    )
      .bind(codeHash, now)
      .run();
    if ((consumed.meta?.changes ?? 0) !== 1) return invalidGrant();

    const row = await env.DB.prepare(
      "SELECT client_id, redirect_uri, subject FROM oauth_codes WHERE code_hash = ?",
    )
      .bind(codeHash)
      .first<{ client_id: string; redirect_uri: string; subject: string }>();
    if (!row) return invalidGrant();
    if (row.client_id !== clientId || row.redirect_uri !== redirectUri) return invalidGrant();

    const accessToken = randomToken(32);
    const refreshToken = randomToken(32);
    await env.DB.prepare(
      "INSERT INTO access_tokens (token_hash, subject, expires_at) VALUES (?, ?, ?)",
    )
      .bind(await sha256Hex(accessToken), row.subject, now + ACCESS_TOKEN_TTL_SECONDS)
      .run();
    await env.DB.prepare(
      "INSERT INTO refresh_tokens (token_hash, subject, created_at) VALUES (?, ?, ?)",
    )
      .bind(await sha256Hex(refreshToken), row.subject, now)
      .run();

    await env.DB.prepare("DELETE FROM oauth_codes WHERE expires_at < ?").bind(now).run();
    await env.DB.prepare("DELETE FROM access_tokens WHERE expires_at < ?").bind(now).run();
    await env.DB.prepare("DELETE FROM oauth_requests WHERE expires_at < ?").bind(now).run();

    return oauthJson({
      token_type: "Bearer",
      access_token: accessToken,
      refresh_token: refreshToken,
      expires_in: ACCESS_TOKEN_TTL_SECONDS,
    });
  }

  if (grantType === "refresh_token") {
    const refreshToken = params.get("refresh_token") ?? "";
    if (!refreshToken) return invalidGrant();

    const refreshHash = await sha256Hex(refreshToken);
    const row = await env.DB.prepare("SELECT subject FROM refresh_tokens WHERE token_hash = ?")
      .bind(refreshHash)
      .first<{ subject: string }>();
    if (!row) return invalidGrant();

    const accessToken = randomToken(32);
    await env.DB.prepare(
      "INSERT INTO access_tokens (token_hash, subject, expires_at) VALUES (?, ?, ?)",
    )
      .bind(await sha256Hex(accessToken), row.subject, now + ACCESS_TOKEN_TTL_SECONDS)
      .run();
    await env.DB.prepare("DELETE FROM access_tokens WHERE expires_at < ?").bind(now).run();

    return oauthJson({
      token_type: "Bearer",
      access_token: accessToken,
      expires_in: ACCESS_TOKEN_TTL_SECONDS,
    });
  }

  return oauthJson({ error: "unsupported_grant_type" }, 400);
}
