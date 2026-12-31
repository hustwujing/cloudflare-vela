import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { isDeepStrictEqual as same } from "node:util";
import { MODEL, ORIGIN, command, uuid, validLookup } from "./guards.mjs";
import { button, check, wait } from "./browser.mjs";

import { examples, examplePlan } from "../../../src/contracts/examples.ts";
import { draft, storedDraft } from "../../../src/contracts/dag.ts";
const digest = (data) => createHash("sha256").update(data).digest("hex");
const canonical = (example, summary) => storedDraft.parse(draft.parse(examplePlan(example, summary)));
// Pin every reviewed objective, authority list, attachment and default summary.
// Refuse new versions even if both the UI and Worker have been updated together.
export function template(name) {
  const expected = "6c5162422657f263b72601a90f4150dbc8dc95586c9383243e9ed37ddf714b60";
  check(
    digest(JSON.stringify([examples, examples.map((e) => canonical(e, e.summary))])) === expected,
    "template-pin",
  );
  const i = ["home-channel", "home-feedback", "home-release", "home-capacity"].indexOf(name);
  const sample = examples[i];
  check(!!sample, "unknown-template");
  const text =
    i === 3
      ? "请用中文列出 A 和 B 每秒请求数及总月费，选每秒至少 1100 个请求且月费最低的方案。说明每月节省多少元，末尾注明每月预算对比。"
      : sample.summary;
  return {
    title: sample.title,
    exampleId: sample.exampleId,
    text,
    edited: text !== sample.summary,
    files: sample.branches.map((b) => [b.name, digest(b.data), Buffer.byteLength(b.data)]),
    plan: canonical(sample, text),
  };
}
export function expectedDigest({ spec, threadId, turnId, ids }) {
  const requestDigest = digest(
    JSON.stringify(["codex", spec.text, ...ids, { firstTurnOnly: true }, { exampleId: spec.exampleId }]),
  );
  return digest(JSON.stringify([threadId, turnId, 1, spec.plan, { id: spec.exampleId, requestDigest }]));
}

// Consume each request only once. The next write waits for the preceding
// server response. A missing response never triggers a repeat click.
export function channelLaunch(page, spec = template("home-channel")) {
  const { files, exampleId, text } = spec;
  let next = 0,
    prior,
    creation,
    thread,
    submitting = false;
  const ids = [];
  const receive = (method, path, status) =>
    page
      .waitForResponse((r) => r.request().method() === method && r.url() === ORIGIN + path, {
        timeout: 18000,
      })
      .then((r) => (r.status() === status ? r.json() : null))
      .catch(() => null);
  return {
    get thread() {
      return thread;
    },
    get submitting() {
      return submitting;
    },
    ids,
    async consume(request, owned) {
      const step = next++;
      const { method, headers, url, postData } = request;
      const header = (name) => Object.entries(headers).find(([k]) => k.toLowerCase() === name)?.[1];
      const key = header("idempotency-key");
      const path = new URL(url).pathname;
      const body = method === "POST" ? JSON.parse(postData) : null;
      if (step === 0) {
        if (method !== "POST" || path !== "/api/threads" || !uuid(key) || !same(body, {})) return false;
        creation = key;
        prior = receive(method, path, 201);
        return true;
      }
      const ack = await prior;
      if (!ack) return false;
      if (step === 1) {
        if (
          !uuid(ack.threadId) ||
          ack.threadId[14] !== "4" ||
          owned.has(ack.threadId) ||
          ack.turnId ||
          ack.activeTurnId
        )
          return false;
        thread = ack.threadId;
        owned.add(thread);
      }
      const base = "/api/threads/" + thread + "/files";
      if (step === 7) {
        if (
          method !== "POST" ||
          !uuid(key) ||
          key === creation ||
          path !== "/api/threads/" + thread + "/turns" ||
          ack.status !== "ready" ||
          ack.id !== ids[1] ||
          !same(body, { text, exampleId, attachmentIds: ids, firstTurnOnly: true })
        )
          return false;
        submitting = true;
        prior = receive(method, path, 201);
        return true;
      }
      if (step > 6) return false;
      const i = Math.floor((step - 1) / 3);
      const [name, sha, size] = files[i];
      if (step % 3 === 1) {
        if (
          method !== "POST" ||
          path !== base ||
          !same(body, { name, size }) ||
          (i === 1 && (ack.status !== "ready" || ack.id !== ids[0]))
        )
          return false;
      } else if (step % 3 === 2) {
        if (
          method !== "PUT" ||
          ack.name !== name ||
          ack.size !== size ||
          !uuid(ack.id) ||
          ids.includes(ack.id) ||
          path !== base + "/" + ack.id + "/parts/1" ||
          header("x-content-sha256") !== sha ||
          digest(postData) !== sha
        )
          return false;
        ids.push(ack.id);
      } else if (
        method !== "POST" ||
        ack.id !== ids[i] ||
        path !== base + "/" + ids[i] + "/complete" ||
        !same(body, {})
      )
        return false;
      prior = receive(method, path, step % 3 === 1 ? 201 : 200);
      return true;
    },
    async receipt() {
      return next === 8 && submitting ? await prior : null;
    },
  };
}
export function channelPlan(p, ctx) {
  const { spec, threadId, turnId, ids } = ctx;
  return (
    uuid(threadId) &&
    uuid(turnId) &&
    ids.length === 2 &&
    ids.every(uuid) &&
    ids[0] !== ids[1] &&
    p?.turnId === turnId &&
    p.exampleId === spec.exampleId &&
    p.version === 1 &&
    p.run === 1 &&
    p.status === "awaiting_confirmation" &&
    p.title === spec.title &&
    p.summaryFile === "" &&
    p.digest === expectedDigest(ctx) &&
    Number.isSafeInteger(p.expiresAt) &&
    p.expiresAt > Date.now() + 30000 &&
    p.nodes?.length === 3 &&
    spec.plan.nodes.every((goal, i) => {
      const n = p.nodes[i];
      return (
        !!n &&
        n.status === "pending" &&
        !n.review &&
        !n.cancelling &&
        !n.error &&
        !n.history?.length &&
        n.attempt === 1 &&
        !n.source &&
        (n.model ?? MODEL) === MODEL &&
        Object.entries(goal).every(([key, value]) => same(n[key], value))
      );
    })
  );
}
function plainMath(text) {
  return text
    .normalize("NFKC")
    .replace(/[*_\x60\s]/g, "")
    .replace(/\\%/g, "%")
    .replace(/\\[dt]?frac\{(\d+)\}\{(\d+)\}/g, "$1/$2");
}
export function channelAnswer(text) {
  const plain = plainMath(text.replace(/\n+/g, "。"));
  // Match the subject at a clause boundary. In “推荐比搜索要高” the word
  // 搜索 is the object of 比, so it cannot start a positive conclusion.
  const clauses = plain
    .replace(/(搜索|推荐)(?:渠道)?(?:的)?(?:(?:下单转化|下单|转化)率)?/g, "$1")
    .split(/[。;,！!:]/)
    .map((s) =>
      s
        .replace(/^>+/, "")
        .replace(/^(?:[-•·]+|\d+[.、])?/, "")
        .replace(/^(?:因此|所以|结论|可见|综上)/, ""),
    );
  const higher = /^搜索(?:为?8(?:\.0+)?%)?(?:比推荐)?(?:要|更|明显)?(?:高出?|领先|胜出|优于|超过|大于|>)/;
  const inverted =
    /^(?:推荐(?:为?5(?:\.0+)?%)?(?:比搜索)?(?:要|更|明显)?(?:高|领先|胜出|优于|超过|大于|>)|搜索(?:比推荐)?(?:更?低|落后|不及|没有|不比))/;
  return (
    clauses.some((s) => higher.test(s)) &&
    !clauses.some((s) => inverted.test(s)) &&
    /(?:搜索|search)[^%]{0,90}(?<![\d.])8(?:\.0+)?%/i.test(plain) &&
    /(?:推荐|feed)[^%]{0,90}(?<![\d.])5(?:\.0+)?%/i.test(plain) &&
    /(?<![\d.])3(?:\.0+)?(?:个?百分点|percentagepoints|pp)/i.test(plain)
  );
}

export function branchMath(text, i) {
  const equation = plainMath(text.replace(/\*(?=\s*100)/g, "×"))
    .replace(/(?:÷|\\div|除以)/g, "/")
    .replace(/\\times/g, "×")
    .replace(/(?:≈|等于|为|\\approx)/g, "=")
    // Remove only paired brackets around the complete intermediate equation.
    .replace(/\((\d+(?:\.0+)?\/\d+(?:\.0+)?=0\.\d+)\)(?==)/g, "$1");
  // Require an unbroken equality, including any intermediate decimal.
  const [orders, visits, rate] = i === 0 ? [16, 200, 8] : [15, 300, 5];
  const fraction = String.raw`(?<![\d.+-])${orders}(?:\.0+)?/${visits}(?:\.0+)?(?![\d.])`;
  const result = String.raw`(?:=0\.0${rate}0*)?(?:×100%)?=${rate}(?:\.0+)?%`;
  return new RegExp(fraction + result).test(equation);
}

export function readyToConfirm(dags, view, p) {
  const u = view.usage;
  return (
    dags.length === 1 &&
    dags[0].digest === p.digest &&
    dags[0].status === "awaiting_confirmation" &&
    dags[0].version === 1 &&
    dags[0].turnId === p.turnId &&
    view.turnId === p.turnId &&
    view.versions.length === 1 &&
    view.versions[0].version === 1 &&
    view.versions[0].status === "awaiting_confirmation" &&
    view.rounds.length === 0 &&
    same(
      view.nodes.map((n) => n.role),
      ["decision", "worker", "worker", "worker"],
    ) &&
    view.nodes.every((n, i) => n.state === "pending" && (!i || (n.startedAt === null && !n.physicalState))) &&
    u.requests === 0 &&
    u.consumed === 0 &&
    u.microUsd === 0 &&
    !u.pending &&
    !u.estimated &&
    !u.heldTokens &&
    !u.heldMicroUsd
  );
}

export async function homeJourney(owner, other, record, track, name) {
  const spec = template(name);
  const { title, files } = spec;
  const { page, read } = owner;
  const note = (stage, data = {}) => record({ case: name, stage, ...data });
  await page.goto(ORIGIN + "/", { waitUntil: "domcontentloaded" });
  const region = page.getByRole("region", { name: "多 Agent 并行试运行", exact: true });
  await button(region, "预览附件和分工 · " + title).click();
  const previews = await page
    .getByRole("dialog", { name: title, exact: true })
    .locator("pre")
    .allTextContents();
  check(
    same(
      previews.map(digest),
      files.map((f) => f[1]),
    ),
    "preview-data",
  );
  const dialog = page.getByRole("dialog", { name: title, exact: true });
  if (spec.edited) await dialog.getByLabel("汇总要求").fill(spec.text);
  else await page.keyboard.press("Escape");
  const launch = channelLaunch(page, spec);
  const socket = page
    .waitForEvent("websocket", {
      predicate: (s) =>
        s.url() === ORIGIN.replace("https:", "wss:") + "/api/threads/" + launch.thread + "/events",
      timeout: 70000,
    })
    .then(
      () => true,
      () => false,
    );
  let turnId,
    tracked = false;
  const started = Date.now();
  try {
    note("launch");
    turnId = await owner.launchHome(launch, () =>
      button(spec.edited ? dialog : region, "一键试运行 · " + title).click(),
    );
    const threadId = launch.thread;
    const base = "/api/threads/" + threadId,
      root = base + "/turns/" + turnId,
      path = base + "/dags";
    await page.getByText("已连接", { exact: true }).first().waitFor();
    check(await socket, "home-socket");
    const history = async () => (await read(base + "/messages")).messages;
    check((await read(base)).kind === "chat" && !(await read("/api/tasks")).tasks.length, "chat-only");
    const first = (await history())[0];
    check(
      first.role === "user" &&
        first.turnId === turnId &&
        first.text === title + "。" + spec.text &&
        first.attachments.length === 2,
      "submitted",
    );
    for (const [i, file] of first.attachments.entries()) {
      check(file.name === files[i][0] && file.id === launch.ids[i], "attachment-order");
      const url = base + "/files/" + file.id + "/content";
      const contents = await page.evaluate(async (u) => {
        const r = await fetch(u, {
          cache: "no-store",
          redirect: "error",
          signal: AbortSignal.timeout(15000),
        });
        return r.ok ? await r.text() : "";
      }, url);
      check(digest(contents) === files[i][1], "attachment-bytes");
      await other.read(url, 404);
    }
    await other.read(root + "/execution", 404);
    await other.read(path, 404);
    note("attachments", { hashes: 2, foreign: 404 });
    let approved, last;
    while (Date.now() - started < 260000) {
      owner.assertSafe();
      const [{ dags }, view, control] = await Promise.all([
        read(path),
        read(root + "/execution"),
        read(base + "/control"),
      ]);
      check(
        view.threadId === threadId &&
          view.turnId === turnId &&
          !view.truncated &&
          !view.nextCursor &&
          view.rounds.length <= 7 &&
          dags.length <= 1 &&
          !control.cards.length,
        "run-scope",
      );
      const p = dags[0];
      const current = [p?.status, view.rounds.length, view.nodes[0]?.state, view.rounds[0]?.adapter].join(
        "/",
      );
      if (last !== current) {
        note("progress", {
          calls: view.rounds.length,
          confirmed: !!approved,

          finished: p?.nodes.filter((n) => n.status === "succeeded").length,
        });
        last = current;
      }
      for (const r of view.rounds) {
        check(
          r.model === MODEL &&
            r.simulated === false &&
            r.transport === "native" &&
            (!r.action ||
              r.action === "message" ||
              (approved && r.action === "read_file" && ["alpha", "beta"].includes(r.nodeId)) ||
              (approved && validLookup(r, view, turnId))),
          "unexpected-tool",
        );
      }
      if (!p) {
        check(!view.rounds.length && !view.nodes.some((n) => n.role === "primary"), "unexpected-planner");
      } else if (!approved) {
        const ctx = { threadId, turnId, spec, ids: launch.ids };
        check(channelPlan(p, ctx), "proposal-mismatch");
        const group = page.getByRole("region", { name: "协作计划 V1", exact: true });
        await group.waitFor();
        check(
          (await group.locator(".dag-heading").innerText()).includes("示例计划") &&
            (await group.locator(".plan-scope").innerText()).includes("不读写文件"),
          "card-policy",
        );
        for (const node of spec.plan.nodes) {
          const toggle = group.locator(".dag-board button").filter({ hasText: node.title });
          if ((await toggle.getAttribute("aria-pressed")) !== "true") await toggle.click();
          const detail = group.locator(".dag-detail .node-contract");
          check(
            (await detail.locator(".contract-objective").textContent()) === node.task &&
              same(
                (await detail.locator("code").allTextContents()).sort(),
                [...node.inputs, ...node.tools].sort(),
              ),
            "rendered-contract",
          );
        }
        const fresh = (await read(path)).dags;
        check(
          channelPlan(fresh[0], ctx) && readyToConfirm(fresh, await read(root + "/execution"), p),
          "stale-plan",
        );
        note("pending-template", { edited: spec.edited, calls: 0, verifiedDigest: true });
        await owner.click(path + "/confirm", command(p), () => button(group, "确认执行").click());
        approved = p.digest;
        note("confirmed");
      } else {
        check(
          p.digest === approved &&
            p.run === 1 &&
            !["failed", "expired", "cancelled", "rejected"].includes(p.status),
          "group-failed",
        );
        if (p.status === "completed" && (await read(base)).idle) {
          const repeat = await read(root + "/execution");
          const usage = await read(root + "/usage");
          check(
            same(view.rounds, repeat.rounds) &&
              same(usage, repeat.usage) &&
              !usage.pending &&
              !usage.estimated &&
              repeat.rounds.every(
                (r) => r.status === "completed" && r.settlement === "verified" && r.adapter === "accepted",
              ),
            "accounting",
          );
          track({ threadId, turnId, view: repeat });
          tracked = true;
          const workers = ["alpha", "beta", "join"].map((id) => view.nodes.find((n) => n.nodeId === id));
          check(
            workers.every(
              (n) =>
                n?.state === "succeeded" &&
                Number.isSafeInteger(n.startedAt) &&
                Number.isSafeInteger(n.endedAt),
            ),
            "worker-state",
          );
          const [a, b, j] = workers;
          const overlapMs = Math.min(a.endedAt, b.endedAt) - Math.max(a.startedAt, b.startedAt);
          check(overlapMs > 0 && j.startedAt >= Math.max(a.endedAt, b.endedAt), "physical-order");
          for (const n of [a, b])
            check(
              same(
                view.rounds.filter((r) => r.nodeId === n.nodeId).map((r) => r.action),
                ["read_file", "message"],
              ) && n.activities.some((x) => x.status === "completed" && x.label === "Reading file"),
              "read-receipt",
            );
          const primary = view.rounds.filter((r) => r.role === "primary");
          check(
            primary.length >= 1 &&
              primary.length <= 2 &&
              view.nodes.filter((n) => n.role === "primary").every((n) => n.mode === "summary") &&
              primary.at(-1)?.action === "message" &&
              primary.slice(0, -1).every((r) => validLookup(r, view, turnId)) &&
              same(
                view.rounds.filter((r) => r.nodeId === "join").map((r) => r.action),
                ["message"],
              ),
            "summary",
          );
          note("read-receipts", { reads: 2, overlapMs, calls: usage.requests, cost: usage.microUsd });
          const details = await Promise.all(
            ["alpha", "beta", "join"].map((id, i) =>
              read(path + "/" + turnId + "/1/nodes/" + id + "?attempt=" + workers[i].attempt),
            ),
          );
          const replies = async () =>
            (await history()).filter((m) => m.role === "assistant" && m.turnId === turnId);
          const original = await replies();
          check(original.length === 1 && original[0].status === "succeeded", "assistant");
          const expected = expectedPresentation(title, turnId, original, details);
          const article = page
            .locator("article")
            .filter({ has: page.getByRole("region", { name: "协作计划 V1", exact: true }) });
          const visible = await checkPresentation(article, expected);
          note("rendered", {
            folded: expected.folded,
            disclosure: expected.folded,
            ordinary: !expected.folded,
          });
          await page.reload({ waitUntil: "domcontentloaded" });
          await page.getByText("已连接", { exact: true }).first().waitFor();
          const after = await checkPresentation(article, expected);
          check(
            visible === after &&
              same(await replies(), original) &&
              same((await read(root + "/execution")).rounds, repeat.rounds),
            "render-refresh",
          );
          note("render-refresh", { repliesUnchanged: true, roundsUnchanged: true });
          const [left, right, joined] = details;
          const results = businessCheck(name, left.text, right.text, joined.text, visible);
          note("answer", results);
          if (name === "home-channel") {
            await followUp(owner, other, threadId, turnId, track, note);
            check((await checkPresentation(article, expected)) === visible, "render-followup");
            const response = page.locator("article").nth(1).locator(":scope > .response");
            await response.waitFor();
            check(/^(?:16|16人)[。.]?$/.test((await response.innerText()).trim()), "visible-followup");
            note("followup-visible");
          }
          check(Object.values(results).every(Boolean), "business-result");
          owner.assertSafe();
          return;
        }
      }
      await wait(1100);
    }
    check(false, "home-deadline");
  } catch (e) {
    if (launch.submitting && !tracked) {
      await owner.stop(launch.thread);
      if (turnId)
        track({
          threadId: launch.thread,
          turnId,
          view: await read("/api/threads/" + launch.thread + "/turns/" + turnId + "/execution"),
        });
    }
    throw e;
  }
}

// Predict disclosure from the released API texts, independently of the
// rendered content. Never trust instructions, links or IDs in assistant JSON.
export function expectedPresentation(title, turnId, rows, details) {
  const replies = rows.filter((m) => m.role === "assistant" && m.turnId === turnId);
  const original = replies.map((r) => r.text).join("");
  const results = details.map((d, i) => ({
    id: ["alpha", "beta", "join"][i],
    status: "succeeded",
    output: d.text,
  }));
  const folded =
    replies.length === 1 &&
    replies[0].status === "succeeded" &&
    details.length === 3 &&
    details.every((d) => d.nextCursor === null && typeof d.text === "string" && !!d.text.trim()) &&
    original === JSON.stringify({ title, version: 1, results });
  return { original, folded, answer: folded ? details[2].text : original };
}

// Render the original message independently of the live page. Mirror Reply's
// inert links, image labels and visible code-copy button. Parse in a detached
// fragment so the comparison never loads remote resources or executes HTML.
const web = createRequire(new URL("../../../web/package.json", import.meta.url));
function ordinaryText(text) {
  const { createElement } = web("react");
  const { renderToStaticMarkup } = web("react-dom/server");
  const { JSDOM } = web("jsdom");
  const components = {
    img: ({ alt }) => alt ?? "",
    a: ({ children, href }) =>
      createElement("span", null, children, href && href !== children ? " (" + href + ")" : ""),
    pre: ({ children }) => createElement("div", null, "复制代码", createElement("pre", null, children)),
  };
  const tree = createElement(
    web("react-markdown").default,
    { remarkPlugins: [web("remark-gfm").default], components },
    text,
  );
  return JSDOM.fragment(renderToStaticMarkup(tree)).textContent;
}

export async function checkPresentation(article, expected) {
  await article.locator(".dag-heading").filter({ hasText: "已完成" }).waitFor();
  const body = article.locator(":scope > .response");
  const disclosure = article.locator(":scope > details.trial-original");
  await body.waitFor();
  if (!expected.folded) {
    check(!(await disclosure.count()), "unexpected-disclosure");
    const rendered = ordinaryText(expected.original);
    const visible = await body.innerText();
    // innerText inserts layout whitespace between Markdown blocks and cells.
    check(
      (await body.textContent()) === rendered && visible.replace(/\s/g, "") === rendered.replace(/\s/g, ""),
      "ordinary-reply",
    );
    return visible;
  }
  const summary = disclosure.locator("summary");
  await summary.waitFor();
  const raw = disclosure.locator("code");
  check((await summary.textContent()) === "查看原始回复" && !(await raw.isVisible()), "disclosure-initial");
  check(
    (await body.textContent()) === expected.answer && (await body.locator("*").count()) === 0,
    "visible-join",
  );
  await summary.click();
  await raw.waitFor();
  check(
    (await raw.textContent()) === expected.original && (await body.textContent()) === expected.answer,
    "disclosure-content",
  );
  await summary.click();
  await raw.waitFor({ state: "hidden" });
  return body.textContent();
}

async function followUp(owner, other, threadId, prior, track, note) {
  const { page, read } = owner;
  const base = "/api/threads/" + threadId;
  const text = "请直接复述此前搜索渠道的下单人数，只回复阿拉伯数字。不要用工具或重新规划。";
  check(
    page.url() === ORIGIN + "/threads/" + threadId &&
      (await read(base + "/messages")).messages.some(
        (m) => m.turnId === prior && m.role === "assistant" && m.status === "succeeded",
      ),
    "chat-history",
  );
  await page.getByLabel("消息", { exact: true }).fill(text);
  let turnId,
    tracked = false;
  try {
    const receipt = await owner.click(base + "/turns", { text }, () => button(page, "发送").click(), 201);
    turnId = receipt.turnId;
    check(uuid(turnId) && turnId !== prior, "follow-turn");
    const root = base + "/turns/" + turnId;
    for (let i = 0; i < 60; i++) {
      owner.assertSafe();
      const [meta, control, v] = await Promise.all([
        read(base),
        read(base + "/control"),
        read(root + "/execution"),
      ]);
      check(
        !control.cards.length &&
          !v.versions.length &&
          v.rounds.length <= 1 &&
          v.rounds.every((r) => !r.action || r.action === "message"),
        "follow-tool",
      );
      if (meta.idle) {
        track({ threadId, turnId, view: v });
        tracked = true;
        const rows = (await read(base + "/messages")).messages;
        const msg = rows.at(-1);
        check(
          msg.role === "assistant" &&
            msg.turnId === turnId &&
            msg.status === "succeeded" &&
            /^(?:16|16人)[。.]?$/.test(msg.text.trim()),
          "follow-response",
        );
        check(
          v.rounds.length === 1 &&
            v.rounds[0].model === MODEL &&
            v.rounds[0].simulated === false &&
            v.rounds[0].adapter === "accepted" &&
            v.rounds[0].settlement === "verified" &&
            same(v.usage, await read(root + "/usage")),
          "follow-usage",
        );
        await other.read(root + "/execution", 404);
        note("follow-up", { history: true, calls: 1, cost: v.usage.microUsd });
        return;
      }
      await wait(1200);
    }
    check(false, "follow-timeout");
  } finally {
    if (!tracked) {
      await owner.stop(threadId);
      if (uuid(turnId) && turnId !== prior)
        track({ threadId, turnId, view: await read(base + "/turns/" + turnId + "/execution") });
    }
  }
}

// These are deliberately narrow acceptance checks for the reviewed examples.
// Ambiguous prose should be examined separately instead of scoring a keyword.
function feedbackDecision(text) {
  const groups = text.split(/[。;\n]|,(?=(?:字号|字体|订单|取货))/).filter(Boolean);
  const pickup = /订单|取货|取餐/;
  const font = /字号|字体|字太小|文字/;
  function matches(group, ids, count) {
    const refs = group.match(/(?<![A-Z0-9])[TR]\d+/g) ?? [];
    // Require an explicit quantity. A ticket ID such as T3 isn't a count.
    const amounts = [...group.matchAll(/(?<![A-Z0-9.])(\d+)(?=条|例|次|件|份|个反馈)/g)];
    return same(refs.sort(), [...ids].sort()) && amounts.length === 1 && Number(amounts[0][1]) === count;
  }
  const orders = groups.filter((group) => pickup.test(group) && !font.test(group));
  const sizes = groups.filter((group) => font.test(group) && !pickup.test(group));
  const priority = groups.filter((group) => /优先|首要|首先|P0|最紧急/.test(group));
  return (
    orders.some((group) => matches(group, ["T1", "T3", "R1"], 3)) &&
    sizes.some((group) => matches(group, ["T2", "R2"], 2)) &&
    priority.length > 0 &&
    priority.every(
      (group) =>
        orders.includes(group) &&
        !/(?:不|无须|无需|未|低优先|尚)/.test(group) &&
        /(?:优先|首先|首要|最紧急|P0)(?:问题|处理|解决|修复|关注|是|为|:|级|级别|的是|阻碍|无法|影响|的){0,4}(?:订单|取货|取餐)|(?:订单|取货|取餐)[^,]{0,18}(?:优先处理|最优先|最紧急|P0)/.test(
          group,
        ),
    )
  );
}

function capacityDecision(text) {
  const choice = /(?:推荐|选择|选用|采用|选|建议|优先)(?:选择|使用|采用|选用)?(?:方案)?([AB])/g;
  const decisions = [...text.matchAll(choice)];
  const positive =
    /(?:^|[。;,:])(?:因此|所以|最终|结论)?(?:推荐|选择|选用|采用|选|建议|优先)(?:选择|使用|采用|选用)?(?:方案)?A(?=$|[。;,:]|方案|每月)/;
  return (
    positive.test(text) &&
    decisions.every((m) => m[1] === "A") &&
    !/(?:不|未|别|勿|避免|拒绝|放弃|排除)[^,。;]{0,8}(?:推荐|建议|选|采用|使用|优先|方案A)|B(?:方案)?(?:更优|胜出|更省)/.test(
      text,
    )
  );
}

function releaseDecision(text) {
  const defer =
    /(?:^|[。;,:])(?:因此|所以|最终|结论)?(?:建议|应当|应|需要|决定)?(?:暂缓|推迟|延期|暂停|延后)(?:2\.4(?:版本)?)?(?:发布|上线)(?:2\.4(?:版本)?)?(?=$|[。;,:])/;
  const denyDelay = /(?:不|无需|未|别|勿|避免|取消|反对)[^,。;]{0,8}(?:暂缓|推迟|延期|暂停|延后)/;
  const proceed = /(?:按期|如期|立即|正常|照常|建议|同意|可以|继续|准许|允许)(?:2\.4(?:版本)?)?(?:上线|发布)/;
  return defer.test(text) && !denyDelay.test(text) && !proceed.test(text);
}

export function businessCheck(name, left, right, joined, final) {
  const clean = (s) =>
    plainMath(s)
      .toUpperCase()
      .replace(/(\d),(?=\d{3}\b)/g, "$1");
  const has = (s, terms) =>
    terms.every((t) =>
      typeof t === "number"
        ? new RegExp("(?<![0-9.])" + t + "(?![0-9]|[.]\\d)").test(s)
        : new RegExp("(?<![A-Z0-9])" + t + "(?![A-Z0-9])").test(s),
    );
  const missing = /订单|取货|取餐/;
  const small = /字号|字体|字太小|文字/;
  const any = (s, tests) => tests.every((t) => t.test(s));
  const tests = {
    "home-channel": [(s) => branchMath(s, 0), (s) => branchMath(s, 1), channelAnswer],
    "home-capacity": [
      (s) => has(clean(s), [1200, 900]),
      (s) => has(clean(s), [1400, 1000]),
      (s) => {
        const t = clean(s);
        return (
          has(t, [1200, 900, 1400, 1000, 100]) &&
          any(t, [
            /A.{0,35}1200.{0,28}900/,
            /B.{0,35}1400.{0,28}1000/,
            /(?:节省|省下|少花|便宜|节约|省|少).{0,12}(?<!\d)100(?!\d)/,
          ]) &&
          capacityDecision(t)
        );
      },
    ],
    "home-feedback": [
      (s) => has(clean(s), ["T1", "T2", "T3"]) && any(s, [missing, small]),
      (s) => has(clean(s), ["R1", "R2"]) && any(s, [missing, small]),
      (s) => feedbackDecision(clean(s.replace(/\n+/g, "。"))),
    ],
    "home-release": [
      (s) => has(clean(s), ["Q2"]) && /重复扣款/.test(s),
      (s) => has(clean(s), ["S1", 3]) && /重复扣款/.test(s),
      (s) => {
        const t = clean(s);
        return (
          has(t, ["Q2", "S1"]) &&
          releaseDecision(t) &&
          any(t, [/重复扣款/, /(?<![A-Z0-9.])3(?:例|次|起|条|件)/, /重试/, /复测|验证|回归/])
        );
      },
    ],
  }[name];
  return {
    alpha: tests[0](left),
    beta: tests[1](right),
    joinedCorrect: tests[2](joined),
    summaryCorrect: tests[2](final),
    ...(name === "home-capacity" ? { editedEnding: /每月预算对比[。.]?$/.test(clean(final)) } : {}),
    plainSummary: !/^\s*(?:\x60{3}(?:json)?\s*)?[{[]/.test(final),
  };
}
