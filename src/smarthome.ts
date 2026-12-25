import { AGENT_USER_ID, DEVICE_ID } from "./constants.ts";
import { sha256Hex } from "./crypto.ts";
import {
  getLightState,
  kelvinToMired,
  LightUnavailableError,
  MAX_KELVIN,
  MIN_KELVIN,
  stateToGoogle,
  updateLightState,
  type LightPatch,
} from "./keylight.ts";
import { reportState } from "./report-state.ts";
import type { Env } from "./types.ts";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

interface SmartHomeRequest {
  requestId?: string;
  inputs?: Array<{ intent?: string; payload?: Record<string, unknown> }>;
}

interface QueryPayload {
  devices?: Array<{ id?: string }>;
}

interface ExecuteCommand {
  devices?: Array<{ id?: string }>;
  execution?: Array<{ command?: string; params?: Record<string, unknown> }>;
}

interface ExecutePayload {
  commands?: ExecuteCommand[];
}

function syncPayload(env: Env) {
  return {
    agentUserId: AGENT_USER_ID,
    devices: [
      {
        id: DEVICE_ID,
        type: "action.devices.types.LIGHT",
        traits: [
          "action.devices.traits.OnOff",
          "action.devices.traits.Brightness",
          "action.devices.traits.ColorSetting",
        ],
        name: {
          defaultNames: ["Elgato Key Light"],
          name: env.DEVICE_NAME || "Key Light",
          nicknames: ["Key Light", "Keylight", "Studio Light"],
        },
        // Report State is enabled once a Google service account is configured.
        willReportState: Boolean(env.GOOGLE_SERVICE_ACCOUNT),
        attributes: {
          colorTemperatureRange: {
            temperatureMinK: MIN_KELVIN,
            temperatureMaxK: MAX_KELVIN,
          },
        },
        deviceInfo: {
          manufacturer: "Elgato",
          model: "Key Light",
          hwVersion: "1.0",
          swVersion: "1.0",
        },
      },
    ],
  };
}

async function queryPayload(payload: QueryPayload | undefined, env: Env, requestId: string) {
  const devices: Record<string, unknown> = {};
  const requested = Array.isArray(payload?.devices) ? payload.devices : [];
  for (const device of requested) {
    if (device?.id !== DEVICE_ID) {
      if (device?.id) devices[device.id] = { status: "ERROR", errorCode: "deviceNotFound" };
      continue;
    }
    try {
      const state = await getLightState(env);
      devices[DEVICE_ID] = { ...stateToGoogle(state), status: "SUCCESS" };
      // Keep Home Graph fresh whenever Google asks for the current state.
      await reportState(env, requestId, state);
    } catch (error) {
      console.warn(
        JSON.stringify({
          event: "light_error",
          intent: "action.devices.QUERY",
          error: error instanceof Error ? error.message : String(error),
        }),
      );
      devices[DEVICE_ID] = {
        status: "ERROR",
        errorCode: error instanceof LightUnavailableError ? "deviceOffline" : "hardError",
      };
    }
  }
  return { devices };
}

async function executePayload(
  payload: ExecutePayload | undefined,
  env: Env,
  requestId: string,
) {
  const responses: Array<Record<string, unknown>> = [];
  const commands = Array.isArray(payload?.commands) ? payload.commands : [];

  for (const command of commands) {
    const ids = Array.isArray(command?.devices)
      ? command.devices
          .map((device) => device?.id)
          .filter((id): id is string => typeof id === "string")
      : [];
    const hasOurDevice = ids.includes(DEVICE_ID);
    const unknownIds = ids.filter((id) => id !== DEVICE_ID);

    if (!hasOurDevice) {
      responses.push({
        ids: ids.length > 0 ? ids : [DEVICE_ID],
        status: "ERROR",
        errorCode: "deviceNotFound",
      });
      continue;
    }

    const patch: LightPatch = {};
    let supported = true;
    for (const execution of command.execution ?? []) {
      const params = execution.params ?? {};
      switch (execution.command) {
        case "action.devices.commands.OnOff":
          if (typeof params.on === "boolean") patch.on = params.on;
          else supported = false;
          break;
        case "action.devices.commands.BrightnessAbsolute":
          if (typeof params.brightness === "number" && Number.isFinite(params.brightness)) {
            patch.brightness = Math.min(100, Math.max(0, Math.round(params.brightness)));
          } else {
            supported = false;
          }
          break;
        case "action.devices.commands.ColorAbsolute": {
          const color = params.color as Record<string, unknown> | undefined;
          const kelvin = color?.temperature;
          if (typeof kelvin === "number" && Number.isFinite(kelvin)) {
            patch.temperature = kelvinToMired(kelvin);
          } else {
            supported = false;
          }
          break;
        }
        default:
          supported = false;
      }
    }

    if (!supported) {
      responses.push({ ids: [DEVICE_ID], status: "ERROR", errorCode: "functionNotSupported" });
    } else {
      try {
        const state = await updateLightState(env, patch);
        responses.push({ ids: [DEVICE_ID], status: "SUCCESS", states: stateToGoogle(state) });
        // Update Home Graph so the Google Home app keeps the new state
        // instead of snapping back to its cached state.
        await reportState(env, requestId, state);
      } catch (error) {
        console.warn(
          JSON.stringify({
            event: "light_error",
            intent: "action.devices.EXECUTE",
            error: error instanceof Error ? error.message : String(error),
          }),
        );
        responses.push({
          ids: [DEVICE_ID],
          status: "ERROR",
          errorCode: error instanceof LightUnavailableError ? "deviceOffline" : "hardError",
        });
      }
    }

    if (unknownIds.length > 0) {
      responses.push({ ids: unknownIds, status: "ERROR", errorCode: "deviceNotFound" });
    }
  }

  return { commands: responses };
}

async function disconnect(env: Env) {
  // Single-owner integration: unlinking revokes every credential.
  await env.DB.prepare("DELETE FROM access_tokens").run();
  await env.DB.prepare("DELETE FROM refresh_tokens").run();
  await env.DB.prepare("DELETE FROM oauth_codes").run();
  await env.DB.prepare("DELETE FROM oauth_requests").run();
  return {};
}

/**
 * POST /smarthome - Google smart home fulfillment.
 * Requires a valid OAuth access token in the Authorization header.
 */
export async function handleSmartHome(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST") {
    return new Response("Method Not Allowed", { status: 405, headers: { Allow: "POST" } });
  }

  const authorization = (request.headers.get("Authorization") ?? "").trim();
  const match = /^Bearer\s+(\S+)$/i.exec(authorization);
  if (!match) {
    console.warn(JSON.stringify({ event: "smarthome_unauthorized", reason: "missing_bearer" }));
    return new Response(JSON.stringify({ error: "unauthorized" }), {
      status: 401,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "WWW-Authenticate": "Bearer",
        "Cache-Control": "no-store",
      },
    });
  }

  const now = Math.floor(Date.now() / 1000);
  const tokenHash = await sha256Hex(match[1]);
  const token = await env.DB.prepare(
    "SELECT subject FROM access_tokens WHERE token_hash = ? AND expires_at > ?",
  )
    .bind(tokenHash, now)
    .first<{ subject: string }>();
  if (!token) {
    console.warn(JSON.stringify({ event: "smarthome_unauthorized", reason: "invalid_or_expired_token" }));
    return new Response(JSON.stringify({ error: "unauthorized" }), {
      status: 401,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "WWW-Authenticate": 'Bearer error="invalid_token"',
        "Cache-Control": "no-store",
      },
    });
  }

  let body: SmartHomeRequest;
  try {
    body = (await request.json()) as SmartHomeRequest;
  } catch {
    console.warn(JSON.stringify({ event: "smarthome_bad_request", reason: "invalid_json" }));
    return json({ error: "bad_request" }, 400);
  }

  const requestId = typeof body?.requestId === "string" ? body.requestId : "";
  const input = body?.inputs?.[0];
  if (!requestId || !input || typeof input.intent !== "string") {
    console.warn(JSON.stringify({ event: "smarthome_bad_request", reason: "missing_inputs", body }));
    return json({ error: "bad_request" }, 400);
  }

  console.log(
    JSON.stringify({
      event: "smarthome_request",
      requestId,
      intent: input.intent,
      payload: input.payload,
    }),
  );

  const respond = (payload: unknown): Response => {
    console.log(JSON.stringify({ event: "smarthome_response", requestId, payload }));
    return json({ requestId, payload });
  };

  switch (input.intent) {
    case "action.devices.SYNC":
      return respond(syncPayload(env));
    case "action.devices.QUERY":
      return respond(await queryPayload(input.payload as QueryPayload | undefined, env, requestId));
    case "action.devices.EXECUTE":
      return respond(await executePayload(input.payload as ExecutePayload | undefined, env, requestId));
    case "action.devices.DISCONNECT":
      return respond(await disconnect(env));
    default:
      return respond({ status: "ERROR", errorCode: "functionNotSupported" });
  }
}
