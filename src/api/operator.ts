import { z } from "zod";
import { publicError } from "../contracts/errors";
import type { CapacityDO } from "../durable-objects/capacity-do";

const control = z.strictObject({ enabled: z.boolean() });

async function authorized(request: Request, secret?: string) {
  const bearer = /^Bearer ([^\s,]+)$/i.exec(request.headers.get("authorization") ?? "");
  if (!secret || !bearer) return false;
  const digest = (value: string) => crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  const [expected, provided] = await Promise.all([digest(secret), digest(bearer[1])]);
  return crypto.subtle.timingSafeEqual(expected, provided);
}

export async function setExecution(
  request: Request, secret: string | undefined, capacity: DurableObjectNamespace<CapacityDO>,
): Promise<Response> {
  if (!await authorized(request, secret)) return publicError("unauthorized", 401);
  const type = request.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  if (type !== "application/json") return publicError("invalid_request", 400);
  const input = control.safeParse(await request.json().catch(() => null)).data;
  if (!input) return publicError("invalid_request", 400);
  return Response.json(await capacity.getByName("global").setExecutionEnabled(input.enabled));
}
