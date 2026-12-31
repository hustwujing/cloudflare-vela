import type { DagDO } from "../durable-objects/dag-do";
import { accessGate, taskPath, threadPath } from "./access";
import { download } from "./artifacts";
import { authRoutes } from "../auth/routes";
import { Unauthorized, type Env } from "../auth/session";
import { publicError } from "../contracts/errors";
import type { ThreadDO } from "../durable-objects/thread-do";
import type { CapacityDO } from "../durable-objects/capacity-do";
import { setExecution } from "./operator";
import { threadRoutes } from "./threads";

type RouterEnv = Env & {
  VELA_ACCESS_CODE?: string;
  ASSETS?: Fetcher;
  VELA_MODEL?: string;
  VELA_MODEL_MODE?: string;
  VELA_OPERATOR_TOKEN?: string;
  FILES?: R2Bucket;
  GLOBAL_STOP?: string;
};
type RouterContext = {
  exports: { DagDO?: DurableObjectNamespace<DagDO>; ThreadDO: DurableObjectNamespace<ThreadDO>; CapacityDO?: DurableObjectNamespace<CapacityDO> };
};

async function route(request: Request, env: RouterEnv, ctx?: RouterContext) {
  const { pathname, origin, protocol, hostname } = new URL(request.url);
  if (request.method === "GET" && pathname === "/health") {
    return Response.json({ status: "ok" });
  }
  if (request.method === "POST" && pathname === "/internal/operator/execution" && ctx?.exports.CapacityDO) {
    const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(hostname);
    if (protocol !== "https:" && !(protocol === "http:" && loopback)) {
      return publicError("forbidden", 403);
    }
    return setExecution(request, env.VELA_OPERATOR_TOKEN, ctx.exports.CapacityDO);
  }
  if (env.VELA_MODEL_MODE === "workers-ai" || env.VELA_ACCESS_CODE !== undefined) {
    const challenge = await accessGate(request, env.VELA_ACCESS_CODE);
    if (challenge) return challenge;
  }
  if ((pathname === "/" || threadPath.test(pathname) || taskPath.test(pathname)) && env.ASSETS) {
    const asset = await env.ASSETS.fetch(new Request(origin + "/", request));
    return new Response(asset.body, asset);
  }
  if (pathname.startsWith("/api/")) {
    if (!["GET", "HEAD", "OPTIONS"].includes(request.method) &&
        request.headers.get("origin") !== origin) {
      return publicError("forbidden", 403);
    }
    if (request.method === "GET" && pathname === "/api/config") {
      const model = ["gpt-oss-20b", "gpt-6.3-astra", "gpt-6.2-sol"].find(value => value === env.VELA_MODEL);
      return Response.json({ model: model ?? null, demo: env.VELA_MODEL_MODE === "staging-fake" });
    }
    const artifact = /^\/api\/artifacts\/([^/]+)(?:\/download)?$/.exec(pathname);
    if (ctx && request.method === "GET" && artifact) {
      return download(request, env, ctx.exports.ThreadDO, artifact[1]);
    }
    if (ctx && (pathname === "/api/account/priority" || /^\/api\/(threads|turns|tasks)(\/|$)/.test(pathname))) {
      return threadRoutes(request, env, ctx.exports.ThreadDO, async () => {
        if (!ctx.exports.CapacityDO || (env.GLOBAL_STOP !== undefined && env.GLOBAL_STOP !== "false")) {
          throw Error("execution_disabled");
        }
        await ctx.exports.CapacityDO.getByName("global").assertEnabled(env.VELA_MODEL_MODE === "workers-ai");
      }, ctx.exports.DagDO, ctx.exports.CapacityDO);
    }
    return authRoutes(request, env, pathname);
  }
  return publicError("not_found", 404);
}

export async function handleRequest(request: Request, env: RouterEnv, ctx?: RouterContext): Promise<Response> {
  let response: Response;
  try {
    response = await route(request, env, ctx);
  } catch (error) {
    response = error instanceof Unauthorized
      ? publicError("unauthorized", 401)
      : publicError("internal_error", 500);
  }
  response.headers.set("cache-control", "no-store");
  response.headers.set("x-content-type-options", "nosniff");
  return response;
}
