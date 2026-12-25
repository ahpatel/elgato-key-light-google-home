import type { Env } from "./types.ts";

// Elgato Key Light color temperature is expressed in mired:
// 143 mired ≈ 7000 K (coolest) and 344 mired ≈ 2907 K (warmest).
export const MIN_MIRED = 143;
export const MAX_MIRED = 344;
export const MIN_KELVIN = 2900;
export const MAX_KELVIN = 7000;

export interface LightState {
  on: boolean;
  brightness: number;
  /** Mired, as understood by the light. */
  temperature: number;
}

export interface LightPatch {
  on?: boolean;
  brightness?: number;
  temperature?: number;
}

export class LightUnavailableError extends Error {}

const LIGHT_URL = "http://keylight/elgato/lights";
const REQUEST_TIMEOUT_MS = 5000;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function miredToKelvin(mired: number): number {
  return Math.round(1_000_000 / clamp(mired, MIN_MIRED, MAX_MIRED));
}

export function kelvinToMired(kelvin: number): number {
  return clamp(
    Math.round(1_000_000 / clamp(kelvin, MIN_KELVIN, MAX_KELVIN)),
    MIN_MIRED,
    MAX_MIRED,
  );
}

function parseLight(payload: unknown): LightState | null {
  const lights = (payload as { lights?: unknown } | null)?.lights;
  if (!Array.isArray(lights) || lights.length === 0) return null;
  const light = lights[0] as Record<string, unknown>;
  if (
    typeof light.on !== "number" ||
    typeof light.brightness !== "number" ||
    typeof light.temperature !== "number"
  ) {
    return null;
  }
  return {
    on: light.on === 1,
    brightness: clamp(Math.round(light.brightness), 0, 100),
    temperature: clamp(Math.round(light.temperature), MIN_MIRED, MAX_MIRED),
  };
}

async function requestLight(env: Env, init: RequestInit): Promise<Response> {
  try {
    // The Workers VPC binding decides the real host and port (the light's IP
    // and 9123). The hostname below is only used for the Host header.
    return await env.KEYLIGHT.fetch(LIGHT_URL, {
      ...init,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    throw new LightUnavailableError(
      `Key Light request failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export async function getLightState(env: Env): Promise<LightState> {
  const response = await requestLight(env, {
    method: "GET",
    headers: { Accept: "application/json" },
  });
  if (!response.ok) {
    throw new LightUnavailableError(`Key Light GET returned ${response.status}`);
  }
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new LightUnavailableError("Key Light GET returned invalid JSON");
  }
  const state = parseLight(payload);
  if (!state) throw new LightUnavailableError("Key Light GET returned an unexpected payload");
  return state;
}

export async function updateLightState(env: Env, patch: LightPatch): Promise<LightState> {
  // Read first and PUT a complete body. Some firmware versions accept partial
  // bodies, older ones expect the full light object, so this works everywhere.
  const current = await getLightState(env);
  const next = {
    on: (patch.on ?? current.on) ? 1 : 0,
    brightness: patch.brightness ?? current.brightness,
    temperature: patch.temperature ?? current.temperature,
  };

  const response = await requestLight(env, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ numberOfLights: 1, lights: [next] }),
  });
  if (!response.ok) {
    throw new LightUnavailableError(`Key Light PUT returned ${response.status}`);
  }

  let payload: unknown = null;
  try {
    payload = await response.json();
  } catch {
    // Some firmware returns an empty body on PUT; fall back to the state we sent.
  }
  return (
    parseLight(payload) ?? {
      on: next.on === 1,
      brightness: next.brightness,
      temperature: next.temperature,
    }
  );
}

/** Convert light state into the shape Google's traits expect. */
export function stateToGoogle(state: LightState) {
  return {
    on: state.on,
    online: true,
    brightness: state.brightness,
    color: { temperatureK: miredToKelvin(state.temperature) },
  };
}
