import { handleAuthorize, handleToken } from "./oauth.ts";
import { handleSmartHome } from "./smarthome.ts";
import type { Env, ExecutionContextLike } from "./types.ts";

async function route(request: Request, env: Env, ctx: ExecutionContextLike): Promise<Response> {
  const url = new URL(request.url);

  switch (url.pathname) {
    case "/oauth/authorize":
      return handleAuthorize(request, env, ctx);
    case "/oauth/token":
      return handleToken(request, env);
    case "/smarthome":
      return handleSmartHome(request, env);
    case "/health":
      return new Response(JSON.stringify({ ok: true }), {
        headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
      });
    default:
      return new Response("Not Found", { status: 404 });
  }
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContextLike): Promise<Response> {
    const response = await route(request, env, ctx);
    // Minimal request log for `wrangler tail`: never log headers, bodies,
    // query strings, or tokens.
    console.log(
      JSON.stringify({
        method: request.method,
        path: new URL(request.url).pathname,
        status: response.status,
      }),
    );
    return response;
  },
};
