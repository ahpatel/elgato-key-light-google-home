// Minimal structural types for the Cloudflare bindings this Worker uses.
// Keeping them local means the code has no runtime or type dependencies.

export interface D1Result<T = unknown> {
  results?: T[];
  success: boolean;
  meta?: { changes?: number; last_row_id?: number };
}

export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  run<T = Record<string, unknown>>(): Promise<D1Result<T>>;
  all<T = Record<string, unknown>>(): Promise<D1Result<T>>;
}

export interface D1Database {
  prepare(query: string): D1PreparedStatement;
  exec(query: string): Promise<unknown>;
}

/** Workers VPC Service binding (or anything with a fetch method). */
export interface KeyLightBinding {
  fetch(input: string | URL | Request, init?: RequestInit): Promise<Response>;
}

export interface RateLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export interface Env {
  DB: D1Database;
  KEYLIGHT: KeyLightBinding;
  /** Optional Cloudflare Rate Limiting binding for /oauth/token. */
  TOKEN_RATE_LIMITER?: RateLimiter;
  /** OAuth Client ID configured in the Google Home Developer Console. */
  GOOGLE_CLIENT_ID: string;
  /** Exact redirect URI Google uses, https://oauth-redirect.googleusercontent.com/r/<project-id>. */
  GOOGLE_REDIRECT_URI: string;
  /** OAuth Client Secret configured in the Google Home Developer Console (Worker secret). */
  GOOGLE_CLIENT_SECRET: string;
  /** Google service account JSON key used for HomeGraph Report State (Worker secret). */
  GOOGLE_SERVICE_ACCOUNT?: string;
  /** Name shown in the Google Home app. */
  DEVICE_NAME?: string;
}

export interface AccessIdentity {
  email?: string;
  [key: string]: unknown;
}

export interface AccessContext {
  getIdentity(): Promise<AccessIdentity | undefined>;
}

export interface ExecutionContextLike {
  access?: AccessContext;
  waitUntil?(promise: Promise<unknown>): void;
}
