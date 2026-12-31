import type { PublicFailure } from "../contracts/failures";
import { WorkerEntrypoint } from "cloudflare:workers";
import { z } from "zod";
import { PublicRuntimeEventSchema, type PublicRuntimeEvent } from "../contracts/events";
import {
  authenticate,
  identitySchema,
  readJson,
  signingKey,
  type ExecutionIdentity,
  type SandboxIdentity,
  type SecretEnv,
} from "./capability";

export const eventsHost = "events.vela.internal";
const events = z
  .array(
    z.strictObject({
      sourceSequence: z.int().positive(),
      event: PublicRuntimeEventSchema.refine(
        (e) => new TextEncoder().encode(JSON.stringify(e)).length <= 65536,
      ),
    }),
  )
  .min(1)
  .max(32);
const wire = z.strictObject({ executionId: z.string(), events });
export const batchSchema = identitySchema.extend({ events });
export type RuntimeEventBatch = z.infer<typeof batchSchema>;
export type RuntimeEventAck = { acknowledgedThrough: number };
export type RuntimeEventRecord = { failure?: PublicFailure; turnId: string; cursor: number; event: PublicRuntimeEvent };
export type RuntimeEventPage = { events: RuntimeEventRecord[]; nextCursor: number | null };

export class OutboundEvents extends WorkerEntrypoint<SecretEnv, SandboxIdentity> {
  async fetch(request: Request) {
    let id: ExecutionIdentity;
    try {
      if (request.method !== "POST" || request.url !== "https://" + eventsHost + "/v1/events") throw Error();
      id = await authenticate(
        request,
        this.ctx.props,
        "events",
        await signingKey(this.env.VELA_CAPABILITY_KEY),
      );
    } catch {
      return new Response(null, { status: 403 });
    }
    try {
      const batch = wire.safeParse(await readJson(request, 32 * (65536 + 128) + 512)).data;
      if (!batch || id.executionId !== batch.executionId) return new Response(null, { status: 400 });
      const thread = this.ctx.exports.ThreadDO.getByName(id.threadId);
      const ack = await thread.appendRuntimeEvents({ ...id, events: batch.events });
      return Response.json(ack);
    } catch (error) {
      const reason = error instanceof Error ? error.message : "";
      if (reason === "invalid_request") return new Response(null, { status: 400 });
      if (["idempotency_conflict", "stale_generation", "not_found"].includes(reason))
        return new Response(null, { status: 409 });
      return new Response(null, { status: 503 });
    }
  }
}
