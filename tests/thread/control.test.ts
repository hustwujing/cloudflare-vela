import { nativeInput } from "../../container/src/workbench-contract.ts";
import { runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import { fixture } from "../sandbox/fixture";
import type { ControlAction, RuntimeCommand } from "../../src/contracts/control";

async function live() {
  const f = await fixture();
  const ready = await f.ready();
  await f.stub.submitExecution(ready);
  const id = { ...ready, executionId: ready.instanceId };
  const { thread } = f;
  await runInDurableObject(thread, (obj) => {
    obj.alarm = async () => {};
  });
  const send = (c: RuntimeCommand) => thread.runtimeControl(id, c);
  const act = (c: ControlAction, key: string = crypto.randomUUID()) => thread.control(id, c, key);
  async function finish(status: "succeeded" | "checkpoint" = "succeeded") {
    await thread.appendRuntimeEvents({
      ...id,
      events: [{ sourceSequence: 1, event: { type: "execution_terminal", status } }],
    });
    await thread.stageProject(id, { files: [], deleted: [] }, []);
    await thread.commitTurnTerminal(id, { snapshot: await f.stub.createSnapshot(ready), artifacts: [] });
    await thread.cleanupTurn(id);
    await thread.reconcileControl();
  }
  return { ...f, send, act, id, finish };
}

it("orders durable inputs, enforces owner and request identity, and never replays an ambiguous native write", async () => {
  const { thread, id, send, act, finish } = await live();
  const first = { action: "steer", targetTurnId: id.turnId, text: "first" } as const;
  await act(first, "k");
  await act(first, "k");
  await expect(Promise.resolve(act({ ...first, text: "other" }, "k"))).rejects.toThrow(
    "idempotency_conflict",
  );
  await expect(Promise.resolve(thread.controlView({ ...id, ownerId: "bob" }))).rejects.toThrow("not_found");
  await act({ action: "steer", targetTurnId: id.turnId, text: "second" });
  await act({ action: "steer", targetTurnId: id.turnId, text: "third" });
  const poll = { op: "poll", native: "native1" } as const;
  const delivery = await send(poll);
  expect(delivery.text).toBe("first");
  await expect(Promise.resolve(send({ ...poll, native: "native2" }))).rejects.toThrow();
  const writer = { native: poll.native, id: delivery.id! };
  expect((await send({ ...writer, op: "send" })).ok).toBe(true);
  expect((await send({ ...writer, op: "send" })).ok).toBe(false);
  await send({ ...writer, op: "ack", result: "applied" });
  const next = await send(poll);
  expect(next.text).toBe("second");
  await send({ ...writer, id: next.id!, op: "send" });
  expect((await send(poll)).text).toBeUndefined();
  await finish();
  const view = await thread.controlView(id);
  expect(view.inbox.map((i) => i.status)).toEqual(["applied", "unknown", "queued"]);
  expect((await thread.getThread(id)).activeTurnId).toBe(view.inbox[2].id);
});
it("pauses at a verified snapshot boundary, keeps a question and resumes it before queued work once", async () => {
  const { thread, id, send, act, finish, container, capacity } = await live();
  await runInDurableObject(thread, (_, { storage }) => {
    storage.sql.exec("UPDATE turns SET priority=2 WHERE turn_id=?", id.turnId);
  });
  await capacity.setAccountPriority(id.ownerId, 3);
  const question = {
    op: "interact",
    id: crypto.randomUUID(),
    request: { name: "ask_user", arguments: { question: "which?", choices: ["a", "b"] } },
  } as const;
  await send(question);
  expect((await act({ action: "pause" })).phase).toBe("pausing");
  const queued = await act({ action: "queue", text: "later" });
  await capacity.setAccountPriority(id.ownerId, 1);
  expect(await thread.admission({ ...id, turnId: queued.inbox[0].id })).toMatchObject({ priority: 3 });
  expect((await send(question)).state).toBe("parked");
  expect((await send({ op: "boundary" })).state).toBe("checkpoint");
  await finish("checkpoint");
  expect(container.running).toBe(false);
  expect((await thread.controlView(id)).phase).toBe("paused");
  const paused = await thread.execution(id);
  expect(paused).toMatchObject({ phase: "paused", rounds: [],
    nodes: [{ state: "checkpoint", waits: [{ action: "ask_user", status: "pending", parked: true }] },
      { state: "queued", continuation: true }], edges: [{ kind: "checkpoint" }] });
  expect(JSON.stringify(paused)).not.toContain("which?");
  await act({ action: "resume" }, "resume");
  await act({ action: "resume" }, "resume");
  await thread.reconcileControl();
  expect((await thread.getThread(id)).activeTurnId).toBeNull();
  await act({ action: "answer", id: question.id, text: "other" });
  expect((await thread.getThread(id)).activeTurnId).toBe(id.turnId);
  const next = await runInDurableObject(
    thread,
    (_, ctx) => ctx.storage.sql.exec("SELECT active_turn_id id FROM thread_state").one().id as string,
  );
  expect(next).not.toBe(id.turnId);
  expect(await thread.admission(id)).toMatchObject({ priority: 2, status: "queued" });
  expect(await runInDurableObject(thread, (_, { storage }) =>
    storage.sql.exec("SELECT priority FROM turns WHERE turn_id=?", next).one().priority)).toBe(2);
  const envelope = await thread.readExecutionEnvelope({
    ...id,
    turnId: next,
    executionId: "turn-" + next + "-g1",
  });
  expect(envelope.text).toContain("other");
  const resumed = await thread.execution(id);
  expect(resumed.nodes[1]).toMatchObject({ id: paused.nodes[1].id, state: "active" });
  expect(JSON.stringify(resumed)).not.toContain(next);
  expect((await thread.listMessages(id)).messages.map((m) => m.text)).toEqual(["private", "later"]);
});
it("authorizes one exact sensitive action once and rejects mismatched, expired and cancelled decisions", async () => {
  const { thread, id, send, act } = await live();
  const request = { name: "run_shell", arguments: { command: "pwd" } } as const;
  const card = { op: "interact", request, id: crypto.randomUUID() } as const;
  expect((await send(card)).state).toBe("pending");
  await expect(
    Promise.resolve(send({ ...card, request: { ...request, arguments: { command: "ls" } } })),
  ).rejects.toThrow();
  await act({ action: "approve", id: card.id }, "yes");
  await act({ action: "approve", id: card.id }, "yes");
  expect((await send(card)).state).toBe("approved");
  expect((await send(card)).state).toBe("denied");
  const other = { ...card, id: crypto.randomUUID() };
  await send(other);
  await runInDurableObject(thread, (_, ctx) => {
    ctx.storage.sql.exec("UPDATE interactions SET expires=0");
  });
  await expect(Promise.resolve(act({ action: "approve", id: other.id }))).rejects.toThrow("stale_generation");
  expect((await send(other)).state).toBe("denied");
  const third = { ...card, id: crypto.randomUUID() };
  await send(third);
  await act({ action: "stop" });
  await expect(Promise.resolve(act({ action: "approve", id: third.id }))).rejects.toThrow();
  await expect(Promise.resolve(send(third))).rejects.toThrow();
  expect((await thread.readTerminal(id)).status).toBe("cancelled");
});

it("keeps group notifications private and idempotent across live delivery, idle wake, and cancellation", async () => {
  const { thread, id, send, finish, act } = await live();
  const g = { root: id.turnId, key: "g-1", text: "untrusted detail" };
  const a = await thread.notifyGroup(id, g);
  expect(a.status).toBe("pending");
  const native = "active";
  const next = await send({ op: "poll", native });
  expect(next.text).toBe(g.text);
  await send({ op: "send", native, id: a.id });
  await send({ op: "ack", native, id: a.id, result: "applied" });
  expect(await thread.notifyGroup(id, g)).toMatchObject({ id: a.id, status: "applied" });
  await finish();
  const idle = { ...g, key: "g-2" };
  const [x, y] = await Promise.all([thread.notifyGroup(id, idle), thread.notifyGroup(id, idle)]);
  expect(x.id).toBe(y.id);
  expect((await thread.getThread(id)).activeTurnId).toBe(g.root);
  expect(JSON.stringify(await thread.listMessages(id))).not.toContain(g.text);
  const pending = await thread.notifyGroup(id, { ...g, key: "g-3" });
  expect(await thread.cancelGroupInput(id, "g-3")).toBe(true);
  expect((await thread.controlView(id)).inbox.at(-1)).toMatchObject({ id: pending.id, status: "failed" });
  await act({ action: "stop" });
  await act({ action: "resume" });
  await expect(Promise.resolve(thread.notifyGroup(id, { ...g, key: "late" }))).rejects.toThrow(
    "stale_generation",
  );
});

it("queues exact native rejections in order and fences an unfinished old dispatch before resuming", async () => {
  const { thread, id, send, finish, act } = await live();
  const first = (await act({ action: "steer", targetTurnId: id.turnId, text: "one" })).inbox[0].id;
  await act({ action: "steer", targetTurnId: id.turnId, text: "two" });
  const native = "native";
  await send({ op: "poll", native });
  await send({ op: "send", native, id: first });
  await send({ op: "ack", native, id: first, result: "queued" });
  const later = await act({ action: "steer", targetTurnId: id.turnId, text: "three" });
  expect(later.inbox.map((item) => item.status)).toEqual(["queued", "queued", "queued"]);
  expect((await send({ op: "poll", native })).id).toBeUndefined();
  await finish();
  expect((await thread.getThread(id)).activeTurnId).toBe(first);
  await runInDurableObject(thread, (_, ctx) => {
    ctx.storage.sql.exec("UPDATE workflow_dispatches SET attempts=1 WHERE turn_id=?", first);
  });
  expect((await act({ action: "pause" })).phase).toBe("paused");
  const stale = { ...id, turnId: first, instanceId: "turn-" + first + "-g1" };
  await expect(Promise.resolve(thread.beginWorkflow(stale))).rejects.toThrow();
  await act({ action: "resume" });
  await expect(Promise.resolve(thread.beginWorkflow(stale))).rejects.toThrow();
  expect(
    await thread.beginWorkflow({ ...stale, generation: 2, instanceId: "turn-" + first + "-g2" }),
  ).toMatchObject({ turnId: first });
});

it("resumes with a small instruction and requires the complete native task plus applied steers", async () => {
  const { thread, id, send, act, finish } = await live();
  const task = "x".repeat(6100) + "keep the final constraint";
  await runInDurableObject(thread, (_, ctx) => {
    ctx.storage.sql.exec("UPDATE messages SET text=? WHERE turn_id=?", task, id.turnId);
  });
  await act({ action: "steer", targetTurnId: id.turnId, text: "preserve changes" });
  const native = "n";
  const next = await send({ op: "poll", native });
  await send({ op: "send", native, id: next.id! });
  await send({ op: "ack", native, id: next.id!, result: "applied" });
  // A body already in flight can legitimately predate this ACK.
  expect(await thread.modelMode(id)).toMatchObject({ required: [nativeInput(id.turnId, task)] });
  await act({ action: "pause" });
  await send({ op: "boundary" });
  await finish("checkpoint");
  await act({ action: "resume" });
  const turnId = await runInDurableObject(thread, (_, ctx) =>
    String(ctx.storage.sql.exec("SELECT active_turn_id FROM thread_state").one().active_turn_id),
  );
  const resumed = { ...id, turnId, executionId: "turn-" + turnId + "-g1" };
  const prompt = await thread.readExecutionEnvelope(resumed);
  expect(prompt.text.length).toBeLessThan(180);
  expect(prompt.text).not.toContain("xxxx");
  await thread.beginWorkflow({ ...resumed, instanceId: resumed.executionId });
  await thread.bindExecution(resumed);
  expect(await thread.modelMode(resumed)).toMatchObject({
    required: [
      nativeInput(id.turnId, task),
      nativeInput(next.id!, "preserve changes"),
      nativeInput(turnId, prompt.text),
    ],
  });
});

it("distinguishes same-text initial, applied steer and continuation identities across a checkpoint", async () => {
  const { thread, id, act, send, finish } = await live();
  await act({ action: "steer", targetTurnId: id.turnId, text: "private" });
  const delivery = await send({ op: "poll", native: "n" });
  await send({ op: "send", id: delivery.id!, native: "n" });
  await send({ op: "ack", id: delivery.id!, native: "n", result: "applied" });
  const marker = (key: string) => "[vela-input:" + key + "]\nprivate";
  expect((await thread.modelMode(id)).required).toEqual([marker(id.turnId)]);
  await act({ action: "pause" });
  await send({ op: "boundary" });
  await finish("checkpoint");
  await act({ action: "resume" });
  const turnId = await runInDurableObject(thread, (_, ctx) =>
    String(ctx.storage.sql.exec("SELECT active_turn_id FROM thread_state").one().active_turn_id),
  );
  const resumed = { ...id, turnId, executionId: "turn-" + turnId + "-g1" };
  await thread.beginWorkflow({ ...resumed, instanceId: resumed.executionId });
  await thread.bindExecution(resumed);
  await act({ action: "steer", targetTurnId: id.turnId, text: "on successor" });
  expect((await thread.runtimeControl(resumed, { op: "poll", native: "next" })).text).toBe("on successor");
  const next = (await thread.modelMode(resumed)).required!;
  expect(next.slice(0, 2)).toEqual([marker(id.turnId), marker(delivery.id!)]);
  expect(next[2]).toContain("[vela-input:" + turnId + "]");
});

it("reports the physical group's failure after a declined steer without surfacing a retired live fallback", async () => {
  const { thread, id, send, finish } = await live();
  const group = { key: "retry", root: id.turnId, text: "private" };
  const notification = await thread.notifyGroup(id, group);
  const native = "native";
  await send({ op: "poll", native });
  const input = { id: notification.id, native };
  await send({ ...input, op: "send" });
  expect((await thread.listMessages(id)).messages[0].status).toBe("running");
  await send({ ...input, op: "ack", result: "queued" });
  await finish();
  const turnId = notification.id;
  const executionId = "turn-" + turnId + "-g1";
  const next = { ...id, turnId, executionId, instanceId: executionId };
  await thread.beginWorkflow(next);
  await thread.bindExecution(next);
  await thread.submissionState(next, false);
  expect((await thread.listMessages(id)).messages[0].status).toBe("running");
  await thread.submissionState(next, true);
  await thread.commitTurnTerminal(next);
  expect((await thread.controlView(id)).inbox[0].status).toBe("failed");
  expect((await thread.listMessages(id)).messages[0].status).toBe("failed");
});

it("rejects a delayed steer after another primary takes over but replays the original acceptance", async () => {
  const { id, act, thread, finish } = await live();
  const first = { action: "steer", targetTurnId: id.turnId, text: "for A" } as const;
  const next = (await act({ action: "queue", text: "B" })).inbox[0].id;
  const accepted = await act(first, "accepted");
  expect(accepted.inbox[1].status).toBe("pending");
  await finish();
  expect((await thread.getThread(id)).activeTurnId).toBe(next);
  await expect(Promise.resolve(act(first, "late"))).rejects.toThrow("stale_generation");
  expect((await act(first, "accepted")).inbox.map((entry) => entry.id)).toEqual([next, accepted.inbox[1].id]);
  await expect(Promise.resolve(act({ ...first, targetTurnId: next }, "accepted"))).rejects.toThrow(
    "idempotency_conflict",
  );
});

it("retains a booting lease through pause until sandbox shutdown is confirmed", async () => {
  const f = await fixture();
  await f.ready();
  expect(f.container.running).toBe(true);
  f.container.destroy = async () => { throw Error("stop_unconfirmed"); };
  expect((await f.thread.control(f.input, { action: "pause" }, "pause")).phase).toBe("pausing");
  await f.capacity.assertReserved(f.input);
  f.container.destroy = async () => { f.container.running = false; };
  await f.thread.reconcileControl();
  expect(f.container.running).toBe(false);
  expect((await f.thread.controlState(f.input)).phase).toBe("paused");
  await expect(Promise.resolve(f.capacity.assertReserved(f.input))).rejects.toThrow("stale_generation");
});

it("keeps planning closed across a checkpoint after a lost live summary ACK with or without the native steer", async () => {
  const { thread, id, act, send, finish } = await live();
  const source = crypto.randomUUID();
  // A prior same-root proposal has completed in parallel with this primary.
  await runInDurableObject(thread, (_, { storage: { sql } }) => {
    sql.exec(`INSERT INTO turns(turn_id,generation,harness,status,created_at,root_id,pause,expires)
      VALUES(?,1,'codex','succeeded',?,?,'waiting',?)`, source, Date.now(), id.turnId, Date.now() + 60000);
  });
  const group = await thread.notifyGroup(id, {
    key: "dag:" + source, root: id.turnId, source, text: "Summarize the verified results.",
  });
  const native = "live";
  const delivery = await send({ op: "poll", native });
  expect(delivery.id).toBe(group.id);
  await send({ op: "send", native, id: group.id });
  // Lose the ACK after handing the instruction to Codex.
  await act({ action: "pause" });
  await send({ op: "boundary" });
  await finish("checkpoint");
  await act({ action: "resume" });
  const turnId = await runInDurableObject(thread, (_, { storage: { sql } }) =>
    String(sql.exec("SELECT active_turn_id FROM thread_state").one().active_turn_id));
  const resumed = { ...id, turnId, executionId: "turn-" + turnId + "-g1" };
  await thread.beginWorkflow({ ...resumed, instanceId: resumed.executionId });
  await thread.bindExecution(resumed);
  expect((await thread.controlView(id)).inbox).toMatchObject([{ id: group.id, status: "unknown" }]);
  const mode = await thread.modelMode(resumed);
  const initial = nativeInput(id.turnId, "private");
  const resume = nativeInput(turnId, (await thread.readExecutionEnvelope(resumed)).text);
  expect(mode.required).toEqual([initial, resume]);
  const { trialRequest } = await import("../../src/services/trial-model");
  for (const steer of [[], [nativeInput(group.id, delivery.text!)]]) {
    const input = [initial, ...steer, resume].map(content => ({ role: "user", content }));
    const query = trialRequest({ input, tools: [{ type: "function", name: "write_output" }] }, mode);
    expect(query.tools.map(tool => tool.name)).toEqual([]);
    expect(query.input).toHaveLength(input.length);
  }
  const nodes = ["a", "b"].map(key => ({ id: key, title: key, task: key, dependsOn: [] }));
  await expect(Promise.resolve(thread.stageDag(resumed, "prepare_dag", { title: "unexpected", nodes })))
    .rejects.toThrow("forbidden");
});

it("requires a matching consumed approval before one HTTP download", async () => {
  const { thread, id, send, act } = await live();
  const url = "https://nodejs.org/dist/index.json";
  const request = { op:"interact", id:crypto.randomUUID(), request:{ name:"https_get", arguments:{url} } } as const;
  const download = (value=url) => Promise.resolve(thread.authorizeDownload(id, value));
  expect((await send(request)).state).toBe("pending");
  await expect(download()).rejects.toThrow("forbidden");
  await act({action:"approve", id:request.id});
  await expect(download()).rejects.toThrow("forbidden");
  expect((await send(request)).state).toBe("approved");
  await expect(download(url+"?other")).rejects.toThrow("forbidden");
  await download();
  await expect(download()).rejects.toThrow("forbidden");
});

it("bounds package downloads by the exact approval and allows a failed mirror fallback once", async () => {
  const { thread, id, send, act } = await live();
  const pkg = "/is-number/-/is-number-7.0.0.tgz";
  const request = { op:"interact", id:crypto.randomUUID(), request:{ name:"npm_install", arguments:{package:"is-number@7.0.0"} } } as const;
  const download = (path=pkg, host="registry.npmmirror.com") =>
    Promise.resolve(thread.authorizeDownload(id,"https://"+host+path));
  expect((await send(request)).state).toBe("pending");
  await act({action:"approve", id:request.id});
  expect((await send(request)).state).toBe("approved");
  for (const path of [pkg+"?q", pkg.replace("7.0","6.0"), "/other/-/other-7.0.0.tgz", "/@s"+pkg])
    await expect(download(path)).rejects.toThrow("forbidden");
  const receipt = await download();
  expect(receipt?.mirror).toEqual(pkg);
  await expect(download(pkg,"registry.npmjs.org")).rejects.toThrow("forbidden");
  await thread.mirrorFailed(id,receipt!);
  await download(pkg,"registry.npmjs.org");
  await thread.mirrorFailed(id,receipt!);
  await expect(download(pkg,"registry.npmjs.org")).rejects.toThrow("forbidden");
  await expect(download()).rejects.toThrow("forbidden");
});
