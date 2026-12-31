import { triple } from "./triple.mjs";
import { workspaceJourney } from "./workspace.mjs";
import { homeJourney } from "./home.mjs";
import {
  checkDecision,
  restrictedFork,
  readyForDownload,
  downloadCsv,
  verifyDelivery,
} from "./contracts.mjs";
import { isDeepStrictEqual } from "node:util";
import { button, check, Failure, wait } from "./browser.mjs";
import {
  approveQuestion,
  assignment,
  command,
  matchesPlan,
  parkedChild,
  validLookup,
  summaryRead,
  wrongSibling,
  openChild,
  MODEL,
  scenarios,
  uuid,
} from "./guards.mjs";

const find = (plan, id) => plan?.nodes.find((n) => n.id === id);
const segment = (view, id) => view.nodes.findLast((n) => n.nodeId === id);
const group = (page, v = 1) => page.getByRole("region", { name: "协作计划 V" + v, exact: true });
const stateList = (p) => ["alpha", "beta", "join"].map((id) => find(p, id)?.status);
const workerStates = ["pending", "running", "succeeded", "failed", "cancelled", "skipped"];

export async function journey(name, owner, other, record, track) {
  if (name === "triple") return triple(owner, other, record, track);
  if (["steer-plan", "recent-task"].includes(name))
    return workspaceJourney(name, owner, other, record, track);
  if (name.startsWith("home-")) return homeJourney(owner, other, record, track, name);
  const job = assignment(name);
  const delivery = name.startsWith("csv-");
  const replacement = ["revise-reject", "replan"].includes(name);
  let downloadRef,
    downloaded,
    held = false,
    cancelAt,
    visibleAt;
  const { page, read, post, click } = owner;
  const { threadId, base } = await owner.create();
  const input = page.getByLabel("消息", { exact: true });
  const path = base + "/dags";
  const created = Date.now();
  let turnId, root, previous, questionId;
  const seen = [];
  const report = (stage, data = {}) => record({ case: name, stage, ...data });
  const submit = () => button(page, "发送").click();
  const decide = (action, body, trigger) => click(path + "/" + action, body, trigger);
  const snapshot = async () => {
    owner.assertSafe();
    const [view, plans, control] = await Promise.all([
      read(root + "/execution"),
      read(path),
      read(base + "/control"),
    ]);
    check(view.threadId === threadId && view.turnId === turnId && !view.nextCursor, "view-scope");
    check(
      plans.dags.every((p) => p.turnId === turnId && p.run === 1) &&
        plans.dags.length <= (replacement ? 2 : 1),
      "unexpected-group",
    );
    check(view.rounds.length === view.usage.requests && view.rounds.length <= scenarios[name], "case-budget");
    check(!control.cards.some((c) => wrongSibling(c, job, turnId)), "cross-role-question");
    for (const [i, r] of view.rounds.entries()) {
      check(
        r.index === i + 1 && r.model === MODEL && r.simulated === false && r.transport === "native",
        "model-receipt",
      );
      check(
        !r.action ||
          r.action === "message" ||
          (!r.nodeId &&
            r.role === "primary" &&
            ((r.index === 1 && r.action === "prepare_dag") ||
              (r.index === 2 &&
                replacement &&
                r.action === (name === "replan" ? "prepare_dag" : "revise_dag")))) ||
          r.action === "ask_user" ||
          (delivery &&
            r.version === 1 &&
            ((r.nodeId === "alpha" && r.action === "write_output") ||
              (name === "csv-typed" && r.nodeId === "join" && r.action === "read_file") ||
              (r.nodeId === "beta" &&
                r.role === "reviewer" &&
                (["inspect_candidates", "submit_review"].includes(r.action) ||
                  (name === "csv-typed" &&
                    ["read_file", "list_files"].includes(r.action) &&
                    view.rounds.filter(
                      (row) => row.nodeId === "beta" && ["read_file", "list_files"].includes(row.action),
                    ).length <= 3))))) ||
          (delivery ? summaryRead(r, view, turnId) : validLookup(r, view, turnId)),
        "unexpected-tool",
      );
      check(!r.nodeId || ["alpha", "beta", "join"].includes(r.nodeId), "unknown-worker");
      if (r.action === "ask_user")
        check(
          (r.nodeId === "alpha" && ["pause", "role-isolation"].includes(name)) ||
            (name === "active-group-cancel" && ["alpha", "beta"].includes(r.nodeId)),
          "question-scope",
        );
    }
    check(
      !control.cards.some((c) => c.request.name !== "ask_user") &&
        control.cards.length <= (name === "active-group-cancel" ? 2 : 1),
      "unexpected-card",
    );
    const plan = plans.dags.at(-1);
    const states = stateList(plan);
    check(
      ["running", "pausing", "paused", "resuming", "stopping", "stopped"].includes(control.phase),
      "unknown-phase",
    );
    if (plan) {
      check(
        [
          "awaiting_confirmation",
          "running",
          "cancelling",
          "cancelled",
          "revising",
          "revised",
          "rejected",
          "resuming",
          "completed",
          "failed",
          "expired",
        ].includes(plan.status) && [1, 2].includes(plan.version),
        "unknown-group-status",
      );
      check(
        states.every((s) => workerStates.includes(s)),
        "unknown-status",
      );
      if (cancelAt && !visibleAt && ["cancelled", "completed"].includes(plan.status)) visibleAt = Date.now();
      if (
        delivery &&
        !held &&
        states[0] === "succeeded" &&
        find(plan, "alpha").publication === "held" &&
        states[1] === "running"
      ) {
        const node = path + "/" + turnId + "/1/nodes/alpha";
        const detail = await read(node);
        const status = await page.evaluate(
          async (path) =>
            (await fetch(path, { redirect: "error", cache: "no-store", signal: AbortSignal.timeout(10000) }))
              .status,
          node + "/artifacts/0",
        );
        if ((await read(path)).dags[0].nodes.find((n) => n.id === "alpha").publication === "held") {
          check(!detail.artifacts.length && !detail.text && status === 404, "held-leak");
          held = true;
          report("review-withheld");
        }
      }
      if (name === "csv-typed" && !downloaded && readyForDownload(plan, downloadRef)) {
        const base = path + "/" + turnId + "/1/nodes/alpha";
        const detail = await read(base);
        downloaded = await downloadCsv({ owner, other, base, job, detail, plan, attempts: 1, held, report });
      }
      if (states[2] === "running")
        check(states[0] === "succeeded" && states[1] === "succeeded", "early-join");
      if (states[0] === "running" && states[1] === "running") seen.push("parallel");
    }
    const key = [plan?.version, plan?.status, ...states, view.rounds.length, control.phase].join("/");
    if (key !== previous) {
      previous = key;
      report("observed", {
        version: plan?.version,
        status: plan?.status,
        states,
        phase: control.phase,
        calls: view.rounds.length,
      });
    }
    return { plan, plans: plans.dags, view, control };
  };
  const until = async (label, condition, ms = 100000) => {
    const until = Math.min(created + 320000, Date.now() + ms);
    while (Date.now() < until) {
      const sample = await snapshot();
      if (await condition(sample)) return sample;
      if (
        ["completed", "failed", "cancelled", "rejected"].includes(sample.plan?.status) &&
        label !== "terminal"
      )
        throw new Failure("early-terminal-" + label);
      if (!sample.plan && ["failed", "cancelled"].includes(sample.view.nodes[0]?.state))
        throw new Failure("no-proposal");
      await wait(1000);
    }
    throw new Failure("timeout-" + label);
  };
  const stable = async (expected) =>
    until(
      "terminal",
      async ({ plan, control }) => {
        if (!["completed", "failed", "cancelled", "rejected"].includes(plan?.status)) return false;
        check(plan.status === expected, "group-outcome");
        const t = await read(base);
        return t.idle && !t.activeTurnId && !control.cards.length;
      },
      140000,
    );
  const visiblePlan = async (spec, v = 1) => {
    const { plan, view } = await until(
      "proposal",
      (x) =>
        x.plan?.version === v &&
        x.plan.status === "awaiting_confirmation" &&
        x.view.versions.at(-1)?.status === "awaiting_confirmation",
    );
    if (!matchesPlan(plan, spec, turnId, v)) {
      const fields = [
        "id",
        "title",
        "task",
        "inputs",
        "tools",
        "outputs",
        "role",
        "source",
        "dependsOn",
        "tokenLimit",
      ].filter((field) =>
        spec.nodes.some((goal) => !isDeepStrictEqual(goal[field], find(plan, goal.id)?.[field])),
      );
      report("mismatch", {
        fields,
        titleChanged: plan.title !== spec.title,
        summaryChanged: !!plan.summaryFile,
      });
      throw new Failure("proposal-mismatch");
    }
    check(!view.rounds.some((r) => r.nodeId), "early-dispatch");
    await group(page, v).waitFor();
    for (const n of spec.nodes) {
      const node = group(page, v).getByRole("button", { name: new RegExp(n.title) });
      if ((await node.getAttribute("aria-pressed")) !== "true") await node.click();
      const detail = group(page, v).locator(".dag-detail .node-contract");
      const expected =
        n.role === "reviewer"
          ? ["list_files", "read_file", "inspect_candidates", "submit_review"]
          : [...n.inputs, ...n.tools];
      check(
        (await detail.locator(".contract-objective").textContent()) === n.task &&
          isDeepStrictEqual((await detail.locator("code").allTextContents()).sort(), expected.sort()),
        "rendered-plan",
      );
      if (!n.inputs.length && n.role === "worker")
        check((await detail.innerText()).includes("无额外材料"), "unexpected-input");
      if (!n.tools.length && n.role === "worker")
        check((await detail.innerText()).includes("无工具权限"), "unexpected-permission");
      if (n.outputs.length) {
        const output = detail.locator(".contract-output");
        const text = await output.innerText();
        check(
          (await output.locator("bdi").textContent()) === "report.csv" &&
            ["必需", "CSV", "至少 2 行", "「tag」", "「value」"].every((s) => text.includes(s)),
          "rendered-delivery",
        );
      }
    }
    const again = (await read(path)).dags.at(-1);
    check(matchesPlan(again, spec, turnId, v) && again.digest === plan.digest, "stale-approval");
    return command(again);
  };
  const stopGroup = (ref) => {
    cancelAt = Date.now();
    return decide("cancel", { ...ref, run: 1 }, () => button(group(page), "停止本组").click());
  };
  const result = async (id) => (await read(path + "/" + turnId + "/1/nodes/" + id)).text;
  const verifyQuestion = async (ref) => {
    const s = await until("question", ({ plan, control }) => {
      check(plan?.digest === ref.digest, "group-identity");
      return (
        find(plan, "alpha").status === "running" &&
        find(plan, "beta").status === "succeeded" &&
        control.cards.length === 1
      );
    });
    const card = s.control.cards[0];
    check(
      uuid(card.id) &&
        card.status === "pending" &&
        card.expiresAt > Date.now() + 5000 &&
        card.node?.turnId === turnId &&
        card.node.version === 1 &&
        card.node.id === "alpha" &&
        isDeepStrictEqual(card.request, {
          name: "ask_user",
          arguments: { question: job.question, choices: [] },
        }),
      "child-card",
    );
    questionId = card.id;
    check(s.view.rounds.filter((r) => r.action === "ask_user").length === 1, "question-count");
    report("child-open");
  };
  const pauseQuestion = async () => {
    const ctl = base + "/control";
    await click(ctl, { action: "pause" }, () => button(page, "暂停").click());
    const parked = await until(
      "paused",
      ({ control, view }) => control.phase === "paused" && view.phase === "paused",
    );
    check(parkedChild(parked.view), "checkpoint");
    check(approveQuestion(parked.control.cards[0], job, turnId, questionId), "not-parked");
    report("parked", { epoch: parked.control.epoch });
    await click(ctl, { action: "resume" }, () => button(page, "继续执行").click());
    const resumed = await until("resume", (x) => x.control.phase === "running" && x.view.phase === "running");
    check(
      resumed.view.rounds.length === parked.view.rounds.length &&
        approveQuestion(resumed.control.cards[0], job, turnId, questionId),
      "premature-resume",
    );
    const card = page.locator(".interaction").filter({ hasText: job.question });
    check((await card.locator("code").innerText()) === questionId, "displayed-card");
    await card.getByLabel("回答", { exact: true }).fill(job.answer);
    check(approveQuestion((await read(ctl)).cards[0], job, turnId, questionId), "stale-answer");
    await click(ctl, { action: "answer", id: questionId, text: job.answer }, () =>
      button(card, "提交回答").click(),
    );
    report("answered-once");
  };
  let started = false;
  try {
    await other.read(base, 404);
    await input.fill(job.text);
    started = true;
    const turn = await click(base + "/turns", { text: job.text }, submit, 201);
    check(uuid(turn.turnId), "turn-receipt");
    turnId = turn.turnId;
    root = base + "/turns/" + turnId;
    await other.read(root + "/execution", 404);
    await other.read(path, 404);
    const ref = await visiblePlan(job.plan);
    let final;
    if (name === "pending-cancel") {
      await stopGroup(ref);
      final = await stable("cancelled");
      check(
        final.view.rounds.length === 1 && !final.view.nodes.some((n) => n.nodeId && n.startedAt),
        "pending-dispatch",
      );
      await post(path + "/confirm", ref, 409);
      report("stale-confirm-409");
    } else if (name === "direct" || name === "reject") {
      await decide(name, ref, () => button(group(page), name === "direct" ? "直接回答" : "拒绝计划").click());
      final = await stable(name === "direct" ? "completed" : "rejected");
      checkDecision(final, name);
      await post(path + "/confirm", ref, 409);
      report("stale-confirm-409");
    } else if (replacement) {
      if (name === "replan") await decide("replan", ref, () => button(group(page), "重新规划").click());
      else {
        await button(group(page), "提出修改").click();
        await input.fill(job.revision);
        await decide("revise", { ...ref, text: job.revision }, submit);
      }
      const next = await visiblePlan(name === "replan" ? job.plan : job.revised, 2);
      check(next.digest !== ref.digest, "unchanged-plan");
      await post(path + "/confirm", ref, 409);
      await decide("reject", next, () => button(group(page, 2), "拒绝计划").click());
      final = await stable("rejected");
      check(
        final.plans[0].status === "revised" && !final.view.rounds.some((r) => r.nodeId),
        "revision-dispatched",
      );
      checkDecision(final, name === "replan" ? "replan" : "revise");
      report("revised-rejected");
    } else if (delivery) {
      downloadRef = ref;
      await decide("confirm", ref, () => button(group(page), "确认执行").click());
      final = await stable("completed");
      check(final.plan.digest === ref.digest, "delivery-plan");
      const candidate = find(final.plan, "alpha");
      report("delivery-attempts", {
        attempt: candidate.attempt,
        repair: !!candidate.repair,
        verified: candidate.validation === "verified",
        priorFailed: candidate.history?.[0]?.validation === "failed",
        held,
      });
      await verifyDelivery({ owner, other, path, turnId, job, final, held, report, downloaded });
    } else {
      await decide("confirm", ref, () => button(group(page), "确认执行").click());
      const cancelGroup = ["group-cancel", "active-group-cancel", "role-isolation"].includes(name);
      if (name === "active-group-cancel") {
        const open = await until(
          "live-decision",
          ({ control, view, plan }) =>
            plan?.status === "running" &&
            control.cards.length > 0 &&
            control.cards.every((card) => openChild(card, view.rounds, job, turnId)),
        );
        check(
          open.plan.digest === ref.digest && find(open.plan, "join").status === "pending",
          "active-cancel-scope",
        );
        report("cancel-during-question", {
          cards: open.control.cards.length,
          calls: open.view.rounds.length,
        });
        await stopGroup(ref);
      }
      if (name === "pause" || name === "role-isolation") {
        await verifyQuestion(ref);
        if (name === "pause") await pauseQuestion();
        else await stopGroup(ref);
      }
      if (name === "node-cancel" || name === "group-cancel") {
        const active = await until(
          "dispatch",
          (x) =>
            x.plan?.status === "running" &&
            find(x.plan, "alpha").status === "running" &&
            (name !== "node-cancel" || !!segment(x.view, "alpha")?.startedAt) &&
            find(x.plan, "beta").status === "running",
        );
        check(
          active.plan.digest === ref.digest && find(active.plan, "join").status === "pending",
          "cancel-scope",
        );
        report("cancel-after-dispatch", {
          started: active.view.nodes.filter((n) => n.nodeId && n.startedAt).length,
        });
        if (name === "group-cancel") await stopGroup(ref);
        if (name === "node-cancel") {
          const first = group(page).getByRole("button", { name: /First tag/ });
          if ((await first.getAttribute("aria-pressed")) !== "true") await first.click();
          await decide("cancel", { ...ref, nodeId: "alpha", attempt: 1 }, () =>
            button(group(page), "停止子任务").click(),
          );
        }
      }
      final = await stable(cancelGroup ? "cancelled" : "completed");
      const { view, plan } = final;
      const states = stateList(plan);
      const first = segment(view, "alpha"),
        second = segment(view, "beta"),
        join = segment(view, "join");
      check(
        plan.digest === ref.digest &&
          ((["group-cancel", "active-group-cancel"].includes(name) && second?.state === "cancelled") ||
            (second?.state === "succeeded" && (await result("beta")).includes(job.right))),
        "independent-sibling",
      );
      if (name === "success" || name === "pause") {
        check(
          states.every((s) => s === "succeeded") &&
            view.edges.filter((e) => e.kind === "dependency").length === 2,
          "completed-fork",
        );
        const left = name === "pause" ? job.answer : job.left;
        const text = await result("join");
        check(
          (await result("alpha")).includes(left) && text.includes(left) && text.includes(job.right),
          "joined-replies",
        );
        const original = view.nodes.find((n) => n.nodeId === "alpha");
        const overlap =
          Math.min(original.endedAt, second.endedAt) - Math.max(original.startedAt, second.startedAt);
        const gap = join.startedAt - Math.max(first.endedAt, second.endedAt);
        check(overlap > 0 && gap >= 0, "parallel-order");
        if (name === "pause") report("scoped-fork", restrictedFork(view));
        if (name === "pause")
          check(
            view.rounds.filter((r) => r.action === "ask_user").length === 1 &&
              original.waits.some((w) => w.parked && w.status === "answered"),
            "restored-question",
          );
        report("joined", { overlapMs: overlap, gapMs: gap });
      } else {
        const failure = name === "budget-failure";
        check(
          states[0] === (failure ? "failed" : "cancelled") &&
            (states[1] === "succeeded" ||
              (["group-cancel", "active-group-cancel"].includes(name) && states[1] === "cancelled")) &&
            states[2] === (cancelGroup ? "cancelled" : "skipped") &&
            !join.startedAt &&
            !view.rounds.some((r) => r.nodeId === "join"),
          "downstream-fence",
        );
        if (name === "active-group-cancel") {
          const waits = view.nodes.flatMap((n) => n.waits);
          check(
            !view.nodes.some((n) => n.mode === "summary") &&
              waits.length > 0 &&
              waits.every((w) => w.action === "ask_user" && w.status === "denied"),
            "cancelled-waits",
          );
          report("questions-closed", { denied: waits.length });
        }
        if (failure) {
          const n = find(plan, "alpha");
          check(
            !n.retryable &&
              n.retryDenied === "budget_exhausted" &&
              first.error === "model_token_budget_exhausted" &&
              !view.rounds.some((r) => r.nodeId === "alpha"),
            "node-limit",
          );
          await post(path + "/retry", { ...ref, nodeId: "alpha", attempt: 1 }, 409);
          check((await read(path)).dags[0].run === 1, "unexpected-retry");
          const alpha = group(page).getByRole("button", { name: /First tag/ });
          if ((await alpha.getAttribute("aria-pressed")) !== "true") await alpha.click();
          const issue = await group(page).locator(".dag-detail .node-issue").first().innerText();
          check(
            first.failure?.code === "model_token_budget_exhausted" &&
              issue.includes("model_token_budget_exhausted") &&
              issue.includes("请检查累计用量"),
            "quota-guidance",
          );
          report("retry-refused-409", { failureCode: true, guidance: true });
        }
      }
      await other.read(path + "/" + turnId + "/1/nodes/beta", 404);
    }
    if (name === "pause" || delivery) {
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.getByText("已连接", { exact: true }).first().waitFor();
      await group(page).waitFor();
      if (delivery) {
        const producer = group(page).getByRole("button", { name: /Make report/ });
        if ((await producer.getAttribute("aria-pressed")) !== "true") await producer.click();
        const node = find(final.plan, "alpha");
        const detail = group(page).locator(".dag-detail");
        await detail
          .locator('.delivery-status[data-result-state="' + node.validation + '"]')
          .first()
          .waitFor();
        if (name === "csv-malformed") {
          const issue = await detail.locator(".node-issue").first().innerText();
          check(
            segment(final.view, "alpha")?.failure?.code === "delivery_rows" &&
              issue.includes("delivery_rows") &&
              issue.includes("请核对计划中的最少行数"),
            "csv-guidance",
          );
          report("delivery-error-guidance");
        }
        if (node.repair) {
          check(
            (await detail.locator(".delivery-status").first().innerText()).includes("自动纠正"),
            "repair-label",
          );
          await detail.locator(".past-attempt button").first().waitFor();
        }
      }
      report("reloaded");
    }
    const repeat = await read(root + "/execution");
    const usage = await read(root + "/usage");
    check(
      !repeat.truncated &&
        isDeepStrictEqual(repeat.rounds, final.view.rounds) &&
        isDeepStrictEqual(repeat.usage, usage) &&
        !usage.pending &&
        !usage.estimated &&
        repeat.rounds.every(
          (r) => r.settlement === "verified" && r.status === "completed" && r.adapter === "accepted",
        ),
      "accounting",
    );
    await other.read(root + "/usage", 404);
    owner.assertSafe();
    report("verified", {
      calls: usage.requests,
      tokens: usage.consumed,
      cost: usage.microUsd,
      foreign: 404,
      parallelObserved: seen.length > 0,
    });
    if (cancelAt && visibleAt) report("cancel-timing", { delayMs: visibleAt - cancelAt });
    track({ threadId, turnId, view: repeat, beganAt: created, visibleAt });
  } catch (error) {
    if (started) {
      await owner.stop(threadId);
      if (turnId) {
        const remaining = await read(root + "/execution");
        track({ threadId, turnId, view: remaining });
        report("stopped-or-idle", { calls: remaining.rounds.length, cost: remaining.usage.microUsd });
      }
    }
    throw error;
  }
}
