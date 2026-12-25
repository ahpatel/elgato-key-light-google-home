import { readFileSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type {
  D1Database,
  D1PreparedStatement,
  D1Result,
  Env,
  ExecutionContextLike,
  KeyLightBinding,
} from "../src/types.ts";

/** A small D1-compatible wrapper around Node's built-in SQLite for tests. */
export function createTestD1(): D1Database {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("../schema.sql", import.meta.url), "utf8"));

  return {
    prepare(query: string): D1PreparedStatement {
      let values: SQLInputValue[] = [];
      const statement = () => db.prepare(query);
      const api: D1PreparedStatement = {
        bind(...args: unknown[]) {
          values = args as SQLInputValue[];
          return api;
        },
        async first<T = Record<string, unknown>>(): Promise<T | null> {
          const row = statement().get(...values) as T | undefined;
          return row ?? null;
        },
        async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
          const result = statement().run(...values);
          return {
            success: true,
            results: [],
            meta: {
              changes: Number(result.changes),
              last_row_id: Number(result.lastInsertRowid),
            },
          };
        },
        async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
          return { success: true, results: statement().all(...values) as T[] };
        },
      };
      return api;
    },
    async exec(sql: string) {
      db.exec(sql);
      return { count: 1, duration: 0 };
    },
  };
}

export interface FakeLight {
  binding: KeyLightBinding;
  readonly state: { on: number; brightness: number; temperature: number };
  setOnline(value: boolean): void;
  readonly requests: string[];
}

/** Simulates the Elgato Key Light HTTP API behind the VPC binding. */
export function createFakeLight(
  initial: { on?: number; brightness?: number; temperature?: number } = {},
): FakeLight {
  let state = { on: 1, brightness: 50, temperature: 200, ...initial };
  let online = true;
  const requests: string[] = [];

  const binding: KeyLightBinding = {
    async fetch(_input, init) {
      const method = (init?.method ?? "GET").toUpperCase();
      requests.push(method);
      if (!online) throw new Error("tunnel is offline");
      if (method === "GET") {
        return Response.json({ numberOfLights: 1, lights: [state] });
      }
      if (method === "PUT") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          lights?: Array<Partial<typeof state>>;
        };
        state = { ...state, ...(body.lights?.[0] ?? {}) };
        return Response.json({ numberOfLights: 1, lights: [state] });
      }
      return new Response("Method Not Allowed", { status: 405 });
    },
  };

  return {
    binding,
    get state() {
      return state;
    },
    setOnline(value: boolean) {
      online = value;
    },
    requests,
  };
}

export const TEST_CLIENT_ID = "https://oauth-redirect.googleusercontent.com/r/test-project-123";
export const TEST_CLIENT_SECRET = "0123456789abcdef0123456789abcdef";
export const TEST_OWNER_EMAIL = "owner@example.com";

export function createTestContext(): ExecutionContextLike {
  return {
    access: {
      getIdentity: async () => ({ email: TEST_OWNER_EMAIL }),
    },
  };
}

export function createTestEnv(light: FakeLight = createFakeLight()): Env {
  return {
    DB: createTestD1(),
    KEYLIGHT: light.binding,
    GOOGLE_CLIENT_ID: TEST_CLIENT_ID,
    GOOGLE_REDIRECT_URI: TEST_CLIENT_ID,
    GOOGLE_CLIENT_SECRET: TEST_CLIENT_SECRET,
    DEVICE_NAME: "Key Light",
  };
}
