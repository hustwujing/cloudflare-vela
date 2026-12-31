import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import { fixture } from "../sandbox/fixture";
import { env as bindings } from "cloudflare:workers";
import {
  applyD1Migrations,
  type D1Migration,
  introspectWorkflowInstance,
  runDurableObjectAlarm,
} from "cloudflare:test";
import worker, { type ThreadDO } from "../../src/index";
import { sha256 } from "../../src/services/capability";
import { createSession, type Env } from "../../src/auth/session";

it.each([true, false])("commits before wakeup, tolerates lost ACK and cancellation=%s", async (cancel) => {
  const f = await fixture();
  const ready = await f.ready();
  await f.stub.submitExecution(ready);
  const ref = { ...ready, executionId: ready.instanceId };
  const next = await f.thread.createTurn({
    ...ready,
    harness: "codex",
    text: "next",
    idempotencyKey: "next",
  });
  await f.thread.appendRuntimeEvents({
    ...ref,
    events: [
      { sourceSequence: 1, event: { type: "public_text_delta", delta: "reply" } },
      { sourceSequence: 2, event: { type: "execution_terminal", status: "succeeded" } },
    ],
  });
  await evictDurableObject(f.thread);
  expect(await f.thread.readTerminal(ref)).toMatchObject({ status: "succeeded" });
  await expect(Promise.resolve(f.thread.readTerminal({ ...ref, generation: 2 }))).rejects.toThrow();
  const sent: unknown[] = [];
  await runInDurableObject(f.thread, async (instance, ctx) => {
    Object.defineProperty(ctx.exports, "TurnWorkflow", {
      configurable: true,
      value: {
        get: async () => ({
          async sendEvent(event: unknown) {
            sent.push(event);
            if (sent.length === 1) throw Error("lost");
          },
        }),
      },
    });
    try {
      await instance.deliverTerminalOutbox().catch(() => {});
      await instance.deliverTerminalOutbox();
    } finally {
      Reflect.deleteProperty(ctx.exports, "TurnWorkflow");
    }
  });
  expect(sent).toHaveLength(2);
  expect(sent[0]).toEqual(sent[1]);
  // This test drives cleanup explicitly. Prevent the 500ms background alarm
  // racing the pre-cleanup reservation assertion on a loaded host.
  await runInDurableObject(f.thread, (instance) => {
    instance.alarm = async () => {};
  });
  const snapshot = await f.stub.createSnapshot(ready);
  await expect(
    Promise.resolve(
      f.thread.commitTurnTerminal(ref, {
        snapshot: { ...snapshot, snapshot: { ...snapshot.snapshot, id: "unpersisted" } },
        artifacts: [],
      }),
    ),
  ).rejects.toThrow();
  await expect(
    Promise.resolve(f.thread.commitTurnTerminal(ref, { snapshot, artifacts: [] })),
  ).rejects.toThrow("invalid_output");
  for (let i = 0; i < 2; i++) await f.thread.stageProject(ref, { files: [], deleted: [] }, []);
  await expect(
    Promise.resolve(f.thread.stageProject(ref, { files: [], deleted: ["stale"] }, [])),
  ).rejects.toThrow("idempotency_conflict");
  if (cancel) await f.thread.cancelTurn(ref);
  const finish = () => f.thread.commitTurnTerminal(ref, { snapshot, artifacts: [] });
  expect((await finish()).status).toBe(cancel ? "cancelled" : "succeeded");
  await finish();
  expect((await f.thread.getThread(ref)).activeTurnId).toBe(next.turnId);
  const messages = (await f.thread.listMessages(ref)).messages;
  expect(messages.filter((m) => m.role === "assistant").map((m) => m.text)).toEqual(["reply"]);
  await f.capacity.assertReserved(ready);
  await f.thread.cleanupTurn(ref);
  expect(f.container.running).toBe(false);
  await expect(Promise.resolve(f.capacity.assertReserved(ready))).rejects.toThrow();
  expect(
    await runInDurableObject(f.stub, (_, ctx) =>
      ctx.storage.sql.exec("SELECT * FROM snapshot_history").toArray(),
    ),
  ).toHaveLength(cancel ? 0 : 1);
});

const env = bindings as Env & {
  FILES: R2Bucket;
  THREAD: DurableObjectNamespace<ThreadDO>;
  TURN_WORKFLOW: Workflow;
  TEST_MIGRATIONS: D1Migration[];
};

it("runs the Workflow to verified download even if terminal precedes wait and D1 is offline", async () => {
  const f = await fixture();
  const id = f.input.instanceId;
  const output = { name: "foo/中文.txt", size: 3, sha256: await sha256("abc"), mime: "text/plain" };
  const port = f.container.getTcpPort();
  let digest = "";
  f.container.getTcpPort = () => ({
    fetch: async (url, init) => {
      if (url?.endsWith("/executions")) {
        const response = await port.fetch(url, init);
        digest = (await response.clone().json<{ digest: string }>()).digest;
        await env.THREAD.getByName(f.input.threadId).appendRuntimeEvents({
          ...f.input,
          executionId: id,
          bootId: "boot",
          sandboxGeneration: 1,
          events: [
            { sourceSequence: 1, event: { type: "output_declared", name: output.name, size: 3 } },
            { sourceSequence: 2, event: { type: "execution_terminal", status: "succeeded" } },
          ],
        });
        return response;
      }
      if (url?.endsWith("/outputs/0") || url?.endsWith("/project/0"))
        return new Response("abc", { headers: { "content-length": "3" } });
      if (url?.endsWith(id))
        return Response.json({
          executionId: id,
          status: "succeeded",
          digest,
          outputs: [output],
          project: { files: [output], deleted: [] },
        });
      return port.fetch(url, init);
    },
  });
  await using instance = await introspectWorkflowInstance(env.TURN_WORKFLOW, id);
  await env.TURN_WORKFLOW.create({ id, params: f.input });
  await instance.waitForStatus("complete");
  expect(f.container.running).toBe(false);
  const message = (await f.thread.listMessages(f.input)).messages[0];
  expect(message).toMatchObject({ status: "succeeded", artifacts: [{ name: output.name, size: 3 }] });
  expect(await f.thread.projectList(f.input)).toMatchObject({
    revision: 1,
    files: [{ path: output.name, size: 3, author: "agent" }],
  });
  expect(await f.thread.summary(f.input)).toMatchObject({
    status: "succeeded", idle: true, unread: true, deliverables: 1,
  });
  const project = await f.thread.projectOpen(f.input, 1);
  const reference = await f.thread.referenceProject(f.input, { path: output.name, version: 1 }, "agent-version");
  expect(reference).toMatchObject({ name: "中文.txt", size: 3, project: { path: output.name, version: 1 } });
  const opened = await f.thread.upload(f.input, { op: "open", id: reference.id });
  expect(opened).toMatchObject({ key: project.key, objectVersion: project.objectVersion });
  await f.thread.upload(f.input, { op: "delete", id: reference.id });
  expect(await (await env.FILES.get(project.key))?.text()).toBe("abc");
  await runDurableObjectAlarm(f.thread);
  expect((await f.thread.readTerminal(f.input)).status).toBe("succeeded");
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  for (const id of ["alice", "bob"])
    await env.DB.prepare("INSERT INTO users VALUES(?,?,?,'v1',1,'','')").bind(id, id, id).run();
  await runDurableObjectAlarm(f.thread);
  const { artifactId } = message.artifacts[0];
  const get = async (userId: string) =>
    worker.fetch(
      new Request("https://vela.test/api/artifacts/" + artifactId, {
        headers: {
          cookie: (await createSession(userId, env)).split(";")[0],
        },
      }),
      env,
      { exports: { ThreadDO: env.THREAD } },
    );
  expect((await get("bob")).status).toBe(404);
  const response = await get("alice");
  expect(response.headers.get("content-disposition")).toContain("attachment;");
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  expect(new TextDecoder().decode(await response.arrayBuffer())).toBe("abc");
  const objectKey = "files/" + artifactId;
  const original = (await env.FILES.head(objectKey))!;
  expect(JSON.stringify(message)).not.toContain(original.version);
  expect(message.artifacts[0]).not.toHaveProperty("objectVersion");
  for (const replacement of ["xyz", "abc"]) {
    const saved = await env.FILES.put(objectKey, replacement, { customMetadata: original.customMetadata });
    expect(saved!.version).not.toBe(original.version);
    expect((await get("alice")).status).toBe(404);
  }
  await runInDurableObject(f.thread, (_, ctx) => {
    ctx.storage.sql.exec("UPDATE artifacts SET expires_at=1; UPDATE deletion_outbox SET due=1");
  });
  expect((await get("alice")).status).toBe(404);
  await runDurableObjectAlarm(f.thread);
  expect(await env.FILES.head("files/" + artifactId)).toBeNull();
  expect(await (await env.FILES.get(project.key))?.text()).toBe("abc");
});

it.each(["files/", "projects/"])(
  "drains a delayed %s write before cancellation and deletion",
  async (prefix) => {
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
    await env.DB.prepare("INSERT INTO users VALUES('alice','alice','alice','v1',1,'','')").run();
    const f = await fixture();
    const ready = await f.ready();
    const { executionId } = await f.stub.submitExecution(ready);
    const ref = { ...ready, executionId };
    const output = { name: "result.txt", size: 3, sha256: await sha256("abc"), mime: "text/plain" };
    const delayed = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    await runInDurableObject(f.stub, async (instance, ctx) => {
      const { digest } = ctx.storage.sql.exec("SELECT digest FROM submissions").one();
      f.container.getTcpPort = () => ({
        fetch: async (url) =>
          url?.endsWith(executionId)
            ? Response.json({
                executionId,
                digest,
                status: "succeeded",
                outputs: [output],
                project: { files: [output], deleted: [] },
              })
            : new Response("abc", { headers: { "content-length": "3" } }),
      });
      const runtime = instance as unknown as { env: { FILES: R2Bucket } };
      const FILES = new Proxy(runtime.env.FILES, {
        get(target, prop) {
          if (prop === "put")
            return async (...args: Parameters<R2Bucket["put"]>) => {
              if (args[0].startsWith(prefix)) {
                const bytes = await new Response(args[1]).arrayBuffer();
                args[1] = bytes;
                delayed.resolve();
                await release.promise;
              }
              return target.put(...args);
            };
          return Reflect.get(target, prop).bind(target);
        },
      });
      runtime.env = { ...runtime.env, FILES };
      const thread = env.THREAD.getByName(ref.threadId);
      await thread.appendRuntimeEvents({
        ...ref,
        events: [{ sourceSequence: 1, event: { type: "execution_terminal", status: "succeeded" } }],
      });
      const collected = instance.collectOutputs(ready).catch((e: Error) => e.message);
      await Promise.race([
        delayed.promise,
        collected.then((result) => {
          throw Error(String(result));
        }),
      ]);
      await thread.cancelTurn(ref);
      expect((await thread.commitTurnTerminal(ref)).status).toBe("cancelled");
      const retire = async () => {
        await thread.cleanupTurn(ref);
        const { version } = await thread.metadata(ref);
        await thread.lifecycle(ref, { action: "delete", version, confirm: true });
        await runDurableObjectAlarm(thread);
      };
      const deleting = retire();
      try {
        await Promise.race([deleting, new Promise<void>((resolve) => setTimeout(resolve, 250))]);
      } finally {
        release.resolve();
      }
      const [, outcome] = await Promise.all([deleting, collected]);
      expect(outcome).toBe("stale_generation");
    });
    expect((await env.FILES.list()).objects.map((o) => o.key)).toEqual([]);
    expect(await runInDurableObject(f.thread, (_, ctx) => ctx.storage.getAlarm())).toBeNull();
  },
);
