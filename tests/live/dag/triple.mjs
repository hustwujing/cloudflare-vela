import { randomUUID } from "node:crypto";
import { isDeepStrictEqual as same } from "node:util";
import { check, wait } from "./browser.mjs";
import { uuid, MODEL } from "./guards.mjs";
import { overlapMs } from "../parallel.mjs";

export function ownQuestion(task, card, parked) {
  return (
    uuid(task.card) &&
    card?.id === task.card &&
    !card.node &&
    card.status === "pending" &&
    (parked ? card.expiresAt === null : card.expiresAt > Date.now() + 5000) &&
    same(card.request, { name: "ask_user", arguments: { question: task.question, choices: [] } })
  );
}
const marker = () => randomUUID().slice(0, 8).toUpperCase();
export async function triple(owner, other, record, track) {
  const { read, post } = owner;
  const note = (stage, data = {}) => record({ case: "triple", stage, ...data });
  const tasks = [];
  const deadline = Date.now() + 175000;
  const poll = async (fn) => {
    while (Date.now() < deadline) {
      owner.assertSafe();
      const result = await fn();
      if (result) return result;
      await wait(1100);
    }
    check(false, "triple-timeout");
  };
  const submit = async (t) => {
    const text =
      t.tag === "C"
        ? "Reply only " + t.answer + ". Use no tools."
        : "A required value is missing. Use ask_user exactly once with these exact arguments: " +
          JSON.stringify({ question: t.question, choices: [] }) +
          ". After receiving my answer, return only the exact value I provided. Do not ask again after resume. No other tools, files or delegation.";
    t.started = true;
    const result = await post("/api/tasks/" + t.threadId + "/submit", { text, attachmentIds: [] }, 201);
    check(uuid(result.turnId), "turn");
    t.turnId = result.turnId;
    t.root = t.base + "/turns/" + t.turnId;
    await other.read(t.root + "/execution", 404);
  };
  const control = (t, action) => (action ? post(t.base + "/control", action) : read(t.base + "/control"));
  const view = async (t) => {
    const v = await read(t.root + "/execution");
    const actions = t.tag === "C" ? ["message"] : ["ask_user", "message"];
    check(
      !v.truncated &&
        !v.nextCursor &&
        !v.versions.length &&
        v.turnId === t.turnId &&
        v.threadId === t.threadId &&
        v.rounds.length <= actions.length &&
        v.rounds.every(
          (r, i) =>
            r.role === "primary" &&
            r.simulated === false &&
            r.model === MODEL &&
            (!r.action || r.action === actions[i]),
        ),
      "triple-receipt",
    );
    return v;
  };
  async function question(t, parked = false) {
    const { cards } = await control(t);
    if (!cards.length && !t.card) return false;
    t.card ??= cards[0]?.id;
    check(cards.length === 1 && ownQuestion(t, cards[0], parked), "triple-question");
    return true;
  }
  try {
    for (const tag of ["A", "B", "C"]) {
      const label = tag + marker();
      tasks.push({
        ...(await owner.newTask(label)),
        tag,
        question: "Which code for " + label + "?",
        answer: tag + marker(),
      });
    }
    const [a, b, c] = tasks;
    // Serialize writes through the one-shot browser gate. Their executions overlap.
    await submit(a);
    await submit(b);
    await poll(async () => {
      await Promise.all([view(a), view(b)]);
      return (await question(a)) && (await question(b));
    });
    check(a.card !== b.card, "triple-cards");
    await submit(c);
    await poll(async () => (await view(c)).nodes[0]?.startedAt);
    await question(a);
    await question(b);
    note("third-started");
    await control(a, { action: "pause" });
    await poll(async () => (await control(a)).phase === "paused");
    await question(a, true);
    const paused = await view(a);
    check(
      paused.nodes[0].state === "checkpoint" &&
        paused.nodes[1]?.state === "queued" &&
        paused.rounds.length === 1,
      "triple-checkpoint",
    );
    await question(b);
    await control(b, { action: "answer", id: b.card, text: b.answer });
    await control(a, { action: "resume" });
    await poll(async () => (await control(a)).phase === "running");
    await question(a, true);
    check((await view(a)).rounds.length === 1, "triple-resume");
    await control(a, { action: "answer", id: a.card, text: a.answer });
    note("answered-once", { questions: 2 });
    const completed = await poll(async () => {
      const views = await Promise.all(tasks.map(view));
      const status = await Promise.all(tasks.map((t) => read(t.base)));
      return status.every((t) => t.idle) && views;
    });
    for (const [i, t] of tasks.entries()) {
      const v = completed[i];
      const result = (await read(t.base + "/messages")).messages.at(-1);
      check(
        result.role === "assistant" && result.status === "succeeded" && result.text.trim() === t.answer,
        "triple-answer",
      );
      check(
        v.rounds.length === (i === 2 ? 1 : 2) &&
          v.rounds.every((r) => r.settlement === "verified" && r.adapter === "accepted") &&
          same(v.usage, await read(t.root + "/usage")),
        "triple-account",
      );
    }
    note("verified", {
      overlapMs: overlapMs(completed.map((v) => v.nodes[0])),
      calls: 5,
      cost: completed.reduce((n, v) => n + v.usage.microUsd, 0),
    });
  } finally {
    let failed = false;
    for (const t of tasks.filter((t) => t.started)) {
      try {
        await owner.stop(t.threadId);
        if (t.turnId)
          track({ threadId: t.threadId, turnId: t.turnId, view: await read(t.root + "/execution") });
      } catch {
        failed = true;
      }
    }
    check(!failed, "triple-cleanup");
  }
}
