import { randomUUID } from "node:crypto";
import { isDeepStrictEqual as same } from "node:util";
import { button, check, wait } from "./browser.mjs";
import { MODEL, ORIGIN, assignment, command, matchesPlan, uuid } from "./guards.mjs";

export function steerQuestion(card, id, question) {
  return (
    uuid(id) &&
    card?.id === id &&
    !card.node &&
    card.status === "pending" &&
    card.expiresAt > Date.now() + 5000 &&
    same(card.request, { name: "ask_user", arguments: { question, choices: [] } })
  );
}

export async function workspaceJourney(name, owner, other, record, track) {
  const { page, read, post, click } = owner;
  const note = (stage, data = {}) => record({ case: name, stage, ...data });
  const recent = name === "recent-task";
  const marker = "QA" + randomUUID().slice(0, 8);
  const title = "回访 " + marker;
  const question = "Which tag for " + marker + "?";
  const text = recent
    ? "Reply exactly " + marker + ". No tools."
    : 'First call ask_user exactly once with question "' +
      question +
      '" and choices []. Wait for my answer. After I answer, you MUST call prepare_dag once. Use exactly the three worker tasks and JSON fields specified in my additional instruction. Do not return a text answer. Do not use other tools before I answer.';
  const { threadId, base } = recent ? await owner.newTask(title) : await owner.create();
  const control = base + "/control";
  const task = "/api/tasks/" + threadId;
  let turnId,
    tracked = false;
  const deadline = Date.now() + 180000;
  const poll = async (fn) => {
    while (Date.now() < deadline) {
      owner.assertSafe();
      const v = await fn();
      if (v) return v;
      await wait(1000);
    }
    check(false, "workspace-timeout");
  };
  try {
    await other.read(base, 404);
    const input = page.getByLabel("消息", { exact: true });
    const send = () => button(page, "发送").click();
    if (!recent) await input.fill(text);
    const receipt = recent
      ? await post(task + "/submit", { text, attachmentIds: [] }, 201)
      : await click(base + "/turns", { text }, send, 201);
    turnId = receipt.turnId;
    check(uuid(turnId), "workspace-turn");
    const root = base + "/turns/" + turnId;
    const execution = async () => {
      const v = await read(root + "/execution");
      check(
        v.threadId === threadId &&
          v.turnId === turnId &&
          !v.nextCursor &&
          !v.truncated &&
          v.rounds.length <= (recent ? 1 : 3) &&
          v.rounds.every(
            (r) =>
              r.model === MODEL &&
              !r.simulated &&
              r.role === "primary" &&
              (!r.action ||
                (recent
                  ? r.action === "message"
                  : ["ask_user", "prepare_dag", "message"].includes(r.action))),
          ),
        "workspace-scope",
      );
      return v;
    };
    await other.read(root + "/execution", 404);
    if (recent) {
      await page.goto(ORIGIN + "/tasks", { waitUntil: "domcontentloaded" });
      const row = page
        .getByRole("region", { name: "最近任务" })
        .getByRole("button", { name: new RegExp(marker) });
      const open = async () => {
        await row.click();
        await page.waitForURL(ORIGIN + "/tasks/" + threadId);
        await page.locator(".prompt").filter({ hasText: marker }).first().waitFor();
      };
      await open();
      await page.goBack();
      await page.waitForURL(ORIGIN + "/tasks");
      await page.reload({ waitUntil: "domcontentloaded" });
      await open();
      await other.read(task, 404);
      note("reopened-after-back-refresh");
    } else {
      const card = await poll(async () => {
        const c = await read(control);
        if (c.cards.length) {
          check(
            c.cards.length === 1 && steerQuestion(c.cards[0], c.cards[0].id, question),
            "primary-question",
          );
          return c.cards[0];
        }
        check(!(await read(base)).idle, "missing-question");
      });
      const plan = assignment("reject");
      await input.fill(plan.text);
      await click(control, { action: "steer", targetTurnId: turnId, text: plan.text }, send);
      const pending = await read(control);
      check(
        pending.inbox.length === 1 &&
          pending.inbox[0].kind === "steer" &&
          pending.cards.length === 1 &&
          steerQuestion(pending.cards[0], card.id, question),
        "steer-open",
      );
      const box = page.locator(".interaction").filter({ hasText: question });
      check((await box.locator("code").innerText()) === card.id, "question-id");
      await box.getByLabel("回答", { exact: true }).fill(marker);
      await click(control, { action: "answer", id: card.id, text: marker }, () =>
        button(box, "提交回答").click(),
      );
      note("steered-then-answered");
      const path = base + "/dags";
      const p = await poll(async () => {
        const [{ dags }, v, c] = await Promise.all([read(path), execution(), read(control)]);
        check(!c.cards.length && dags.length <= 1, "repeated-question");
        if (dags.length) {
          check(
            matchesPlan(dags[0], plan.plan, turnId) &&
              same(
                v.rounds.map((r) => r.action),
                ["ask_user", "prepare_dag"],
              ) &&
              v.rounds.every((r) => r.adapter === "accepted"),
            "steered-proposal",
          );
          return dags[0];
        }
        check(!(await read(base)).idle, "steer-no-plan");
      });
      await click(path + "/reject", command(p), () =>
        button(page.getByRole("region", { name: "协作计划 V1", exact: true }), "拒绝计划").click(),
      );
      note("steered-plan-rejected");
    }
    await poll(async () => {
      const c = await read(control);
      check(!c.cards.length, "workspace-decision");
      return (await read(base)).idle;
    });
    const v = await execution();
    track({ threadId, turnId, view: v });
    tracked = true;
    const history = (await read(base + "/messages")).messages;
    check(
      same(v.usage, await read(root + "/usage")) &&
        v.rounds.every(
          (r) => r.status === "completed" && r.adapter === "accepted" && r.settlement === "verified",
        ),
      "workspace-settlement",
    );
    if (recent)
      check(
        history.at(-1).text.trim() === marker && v.rounds.length === 1 && v.rounds[0].action === "message",
        "task-text",
      );
    else
      check(
        v.rounds.length === 2 &&
          v.versions.length === 1 &&
          v.versions[0].status === "rejected" &&
          (await read(control)).inbox[0].status === "applied",
        "steer-result",
      );
    note("verified", { calls: v.rounds.length, cost: v.usage.microUsd });
  } finally {
    if (!tracked) {
      await owner.stop(threadId);
      if (uuid(turnId))
        track({ threadId, turnId, view: await read(base + "/turns/" + turnId + "/execution") });
    }
  }
}
