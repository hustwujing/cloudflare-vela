import { expect, it } from "vitest";
import { runInDurableObject } from "cloudflare:test";
import { fixture } from "../sandbox/fixture";
import { OutboundEvents } from "../../src/services/outbound-events";
import { signingKey, issueCapability } from "../../src/services/capability";
const item = (sourceSequence: number) => ({
  sourceSequence,
  event: { type: "public_text_delta" as const, delta: "public" },
});
const terminal = {
  sourceSequence: 2,
  event: { type: "execution_terminal" as const, status: "succeeded" as const },
};
it("commits contiguous batches, retries and terminal outbox atomically", async () => {
  const { thread, input, next } = await fixture();
  const ref = { ...input, executionId: input.instanceId, bootId: "boot", sandboxGeneration: 1 };
  const append = (...events: (ReturnType<typeof item> | typeof terminal)[]) =>
    Promise.resolve(thread.appendRuntimeEvents({ ...ref, events }));
  await expect(append(item(1))).rejects.toThrow();
  await thread.bindExecution(ref);
  await expect(Promise.resolve(thread.bindExecution({ ...ref, bootId: "other" }))).rejects.toThrow();
  await expect(append(item(1), item(3))).rejects.toThrow();
  expect((await thread.listEvents()).events).toEqual([]);
  await append(item(1));
  await expect(
    append({ ...item(1), event: { type: "public_text_delta", delta: "changed" } }),
  ).rejects.toThrow();
  await expect(append(terminal, item(3))).rejects.toThrow();
  expect(await append(item(1), terminal)).toEqual({ acknowledgedThrough: 2 });
  expect(await append(terminal)).toEqual({ acknowledgedThrough: 2 });
  await expect(append(item(3))).rejects.toThrow();
  expect((await thread.listEvents(1)).events).toEqual([
    { cursor: 2, turnId: input.turnId, event: terminal.event },
  ]);
  expect(
    await runInDurableObject(thread, (_, ctx) =>
      ctx.storage.sql.exec("SELECT cursor FROM terminal_delivery_outbox").one(),
    ),
  ).toEqual({ cursor: 2 });
  await next();
  await expect(append(terminal)).rejects.toThrow();
});

async function eventProxy() {
  const { thread, input } = await fixture();
  const { ownerId, threadId, turnId, generation, instanceId: executionId } = input;
  const props = { ownerId, threadId, turnId, generation, executionId, sandboxGeneration: 1, bootId: "boot" };
  await thread.bindExecution(props);
  const secret = "a".repeat(32);
  const token = await issueCapability(
    { ...props, kid: "v1", issuedAt: Date.now(), expiresAt: Date.now() + 60000, scopes: ["events"] },
    await signingKey(secret),
  );
  const worker = new OutboundEvents(
    { props, exports: { ThreadDO: { getByName: () => thread } } } as unknown as ExecutionContext,
    { VELA_CAPABILITY_KEY: secret },
  );
  const post = (body: BodyInit, bearer = token) =>
    worker.fetch(
      new Request("https://events.vela.internal/v1/events", {
        method: "POST",
        headers: { authorization: "Bearer " + bearer, "content-type": "application/json" },
        body,
      }),
    );
  const send = (events: unknown, id = executionId) => post(JSON.stringify({ executionId: id, events }));
  return { post, send, thread };
}

it("keeps the same bearer usable after a failed body stream", async () => {
  const { post, send, thread } = await eventProxy();
  let first = true;
  const broken = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (first) controller.enqueue(new TextEncoder().encode("{"));
      else controller.error(new Error("connection reset"));
      first = false;
    },
  });
  expect((await post(broken)).status).toBe(503);
  expect((await post("{")).status).toBe(400);
  expect((await post(new Uint8Array([255]))).status).toBe(400);
  expect((await post("{}", "invalid")).status).toBe(403);
  expect((await thread.listEvents()).events).toHaveLength(0);
  expect(await (await send([item(1)])).json()).toEqual({ acknowledgedThrough: 1 });
  expect((await thread.listEvents()).events).toHaveLength(1);
});

it("rejects hidden fields, wrong executions and oversized batches before committing", async () => {
  const { send, thread } = await eventProxy();
  for (const events of [
    [],
    [{}],
    Array(33).fill(item(1)),
    [{ ...item(1), event: { ...item(1).event, hidden: true } }],
    [{ ...item(1), event: { ...item(1).event, delta: "a".repeat(65536) } }],
  ])
    expect((await send(events)).ok).toBe(false);
  expect((await send([item(1)], "bad")).ok).toBe(false);
  expect((await thread.listEvents()).events).toHaveLength(0);
  for (let i = 1; i <= 201; i += 25)
    expect((await send(Array.from({ length: 25 }, (_, j) => item(i + j)))).ok).toBe(true);
  const page = await thread.listEvents();
  expect(page.events).toHaveLength(200);
  expect(page.nextCursor).toBe(200);
  expect((await thread.listEvents(200)).events).toHaveLength(25);
});

it("installs the exact boot binding before POST and hashes the boot control token", async () => {
  const { ready, starts, submissions, stub, thread, input } = await fixture();
  const plan = await ready();
  await expect(Promise.resolve(stub.submitExecution({ ...plan, bootId: "wrong" }))).rejects.toThrow();
  expect(submissions).toHaveLength(0);
  expect(await stub.submitExecution(plan)).toEqual({ executionId: input.instanceId });
  const request = submissions[0];
  const token = new Headers(request.headers).get("authorization")!.slice(7);
  const { sha256, verifyCapability } = await import("../../src/services/capability");
  expect(starts[0].env!.RUNTIME_CONTROL_SHA256).toBe(await sha256(token));
  expect(starts[0].env).not.toHaveProperty("VELA_CAPABILITY_KEY");
  const payload = JSON.parse(String(request.body));
  expect(payload.text).toBe("private");
  const key = await signingKey("test-only".repeat(5));
  for (const scope of ["events", "model"]) {
    const claims = await verifyCapability(scope === "model" ? payload.modelToken : payload.eventToken, key);
    expect(claims).toMatchObject({ executionId: input.instanceId, scopes: [scope], bootId: plan.bootId });
    await thread.assertModelAllowed(claims);
  }
});
