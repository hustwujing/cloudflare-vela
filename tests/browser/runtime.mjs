import { DurableObject } from "cloudflare:workers";
export { default, ThreadDO, CapacityDO, TurnWorkflow, DagDO, DagWorkflow, NodeWorkflow } from "./index.js";

// No Container or AI binding. The production Workflow drives this deterministic substitute.
export class SandboxDO extends DurableObject {
  ensureRunning(plan) {
    return { ...plan, sandboxGeneration: 1, bootId: "browser-test" };
  }
  startRequested(plan) {
    return plan;
  }
  waitUntilReady(plan) {
    return plan;
  }
  isRunning() {
    return true;
  }
  assertStagedSnapshot() {}
  finishAllocation() {}
  createSnapshot(plan) {
    return { ...plan, snapshot: { id: "browser-test" } };
  }
  async submitExecution(plan) {
    const ref = { ...plan, executionId: plan.instanceId };
    const thread = this.ctx.exports.ThreadDO.getByName(plan.threadId);
    await thread.bindExecution(ref);
    await thread.freezeInputs(ref);
    await thread.submissionState(ref, false);
    await thread.submissionState(ref, true);
    const files = await thread.inputManifest(ref, "current");
    const append = (sourceSequence, event) =>
      thread.appendRuntimeEvents({ ...ref, events: [{ sourceSequence, event }] });
    const { text } = await thread.readExecutionEnvelope(ref);
    const { mode } = await thread.modelMode(ref);
    if (mode === "node" && text.includes("VELA_RETRY_AUDIT")) {
      const handoff = JSON.parse(text.split("\n")[1]);
      if (handoff.reference !== "VELA_RETRY_AUDIT\nbatch,count\nS-16,9") throw Error("missing_reference");
      const { rootTurnId } = await thread.modelScope(ref);
      const marker = "fixture/" + rootTurnId + "/bank";
      if (handoff.task === "Bank" && !await this.env.FILES.head(marker)) {
        await this.env.FILES.put(marker, "failed");
        await append(1, { type: "execution_terminal", status: "failed", error: { code: "internal_error", message: "Internal error" } });
        return { executionId: plan.instanceId };
      }
      if (handoff.task === "Auditor" && files.filter(f => f.path.startsWith("upstream/")).length !== 2)
        throw Error("missing_dependency");
    }
    if (mode === "summary" || (mode === "node" && text.includes("汇总的资料"))) {
      const expected =
        mode === "summary" ? (text.includes("检查交付文件") || text.includes("内容符合要求") || text.includes("dependency_failed") ? 1 : 3) : 2;
      const upstream = files.filter((f) => f.path.startsWith("upstream/"));
      if (upstream.length !== expected) throw Error("missing_dependency");
      for (const f of upstream) {
        const part = await thread.inputPart(ref, "current", files.indexOf(f), 0);
        const body = await this.env.FILES.get(part.key);
        if (
          !body ||
          body.size !== f.size ||
          body.customMetadata.sha256 !== f.sha256 ||
          (await body.text()) !== "hello"
        )
          throw Error("invalid_dependency");
      }
    }
    if (text === "VELA_FIXTURE_ERROR" && mode === "primary") {
      await append(1, { type: "execution_terminal", status: "failed", error: { code: "internal_error", message: "Internal error" } });
      return { executionId: plan.instanceId };
    }
    const parallel = /检查数据([甲乙])/.exec(text);
    if ((text.includes("VELA_WORKBENCH") || parallel) && mode === "primary") {
      if (
        !parallel &&
        (!files.some((f) => f.path === "project/src/test.ts") ||
          !files.some((f) => f.path.endsWith("/code.zip")))
      )
        throw Error("missing_files");
      const wait = async (poll) => {
        for (let i = 0; i < 300; i++) {
          const result = await poll();
          if (result) return result;
          await new Promise((resolve) => setTimeout(resolve, 200));
        }
        throw Error("fixture_timeout");
      };
      const interact = (name, args) => {
        const id = crypto.randomUUID();
        return wait(async () => {
          const reply = await thread.runtimeControl(ref, {
            op: "interact",
            id,
            request: { name, arguments: args },
          });
          return reply.state !== "pending" && reply;
        });
      };
      if (parallel) {
        const name = parallel[1];
        if (name === "甲" && !files.some((f) => f.path.endsWith("/notes.txt")))
          throw Error("missing_attachment");
        await append(1, { type: "activity_started", activityId: "review", label: "Running command" });
        // In the isolated task-center scenario, two visible tasks plus these
        // reservations occupy this owner's 20 staging slots until the decision.
        const capacity = this.ctx.exports.CapacityDO.getByName("global");
        const held = [];
        try {
          if (name === "乙") {
            for (let i = 0; i < 18; i++) {
              held.push(await capacity.reserveContainer({
                ownerId: plan.ownerId, threadId: crypto.randomUUID(), turnId: crypto.randomUUID(), generation: 1,
              }));
            }
          }
          const decision = await interact("run_shell", { command: "echo " + name });
          if (decision.state !== (name === "甲" ? "approved" : "denied")) throw Error("wrong_decision");
        } finally {
          await Promise.all(held.map((receipt) => capacity.releaseContainer(receipt)));
        }
        await append(2, { type: "activity_completed", activityId: "review" });
        const answer = await interact("ask_user", { question: "确认" + name + "的报告格式", choices: [] });
        if (answer.text !== name + "表") throw Error("wrong_answer");
        // Let the browser leave the first task before the real Workflow completes it.
        if (name === "甲") await wait(() => this.env.FILES.head("fixture/release-first"));
        await append(3, { type: "public_text_delta", delta: name + "表已生成" });
        await append(4, { type: "execution_terminal", status: "succeeded" });
        return { executionId: plan.instanceId };
      }
      await append(1, { type: "activity_started", activityId: "transfer", label: "准备文件 100%" });
      await append(2, { type: "activity_completed", activityId: "transfer" });
      await append(3, { type: "activity_started", activityId: "run", label: "Running command" });
      if ((await interact("run_shell", { command: "cd project\n  node --test" })).state !== "approved")
        throw Error("fixture_approval");
      await append(4, { type: "activity_completed", activityId: "run" });
      const native = "browser";
      const { id, batch } = await wait(async () => {
        const reply = await thread.runtimeControl(ref, { op: "poll", native });
        return reply.id && reply;
      });
      if (!batch || !(await thread.inputManifest(ref, batch)).some((f) => f.path.endsWith("/more.txt")))
        throw Error("missing_batch");
      if (!(await thread.runtimeControl(ref, { op: "send", id, native })).ok) throw Error("missing_permit");
      await thread.runtimeControl(ref, { op: "ack", id, native, result: "applied" });
      if ((await interact("npm_install", { package: "is-number@7.0.0" })).state !== "denied")
        throw Error("fixture_denial");
      const answer = await interact("ask_user", {
        question: "选择输出格式",
        choices: ["Markdown", "纯文本"],
      });
      if (answer.text !== "Markdown") throw Error("wrong_answer");
      await append(5, { type: "public_text_delta", delta: "回答已收到" });
      await wait(async () => (await thread.runtimeControl(ref, { op: "boundary" })).state === "checkpoint");
      await append(6, { type: "execution_terminal", status: "checkpoint" });
    } else if (text.startsWith("Resume unfinished work.") || text.startsWith("之后再执行")) {
      await append(1, {
        type: "public_text_delta",
        delta: text.startsWith("Resume") ? "已恢复" : "队列任务已完成",
      });
      await append(2, { type: "execution_terminal", status: "succeeded" });
    } else if (text === "整理上线检查清单，列出验证步骤") {
      await append(1, {
        type: "public_text_delta",
        delta: [
          "## 上线检查",
          "",
          "| 环节 | 验证步骤 |",
          "|---|---|",
          "| 回归测试 | 覆盖主流程和异常输入 |",
          "| 交付 | 核对构建产物 |",
          "",
          "先在本地运行测试。",
          "",
          "```sh",
          "npm test",
          "```",
          "",
          "![附件](https://blocked.invalid/img) [不可用](javascript:alert(1))",
          "<img src=https://blocked.invalid/asset>",
        ].join("\n"),
      });
    } else if (mode === "primary" && text === "VELA_DELIVERY") {
      const task = (id, title, dependsOn = []) => ({
        id, title, task: title + "的资料", dependsOn, tools: ["write_output"],
        inputs: dependsOn.map(p => "upstream:" + p),
        outputs: [{ name: "hello.txt", type: "text", required: true }],
      });
      const delta = await thread.stageDag(ref, "prepare_dag", {
        title: "交付校验", nodes: [task("build", "整理甲组"), task("other", "整理乙组"), task("join", "汇总", ["build", "other"])],
      });
      await append(1, { type: "public_text_delta", delta });
      await append(2, { type: "execution_terminal", status: "succeeded" });
    } else if (mode === "node" && text.includes("整理甲组的资料") && !JSON.parse(text.split("\n")[1]).correction) {
      await this.ctx.storage.put("no-files:" + plan.instanceId, true);
      await append(1, { type: "public_text_delta", delta: "仅有文字声明" });
      await append(2, { type: "execution_terminal", status: "succeeded" });
    } else if (mode === "primary" && text.startsWith("VELA_RETRY_AUDIT")) {
      const task = (id, dependsOn = []) => ({ id, title: id, task: id, dependsOn, inputs: ["root_user", ...dependsOn.map(p => "upstream:" + p)], tools: ["write_output"] });
      const delta = await thread.stageDag(ref, "prepare_dag", {
        title: "Synthetic audit", nodes: [task("Bank"), task("Checker"), task("Auditor", ["Bank", "Checker"])],
      });
      await append(1, { type: "public_text_delta", delta });
      await append(2, { type: "execution_terminal", status: "succeeded" });
    } else if (text === "VELA_REVIEW") {
      const delta = await thread.stageDag(ref, "prepare_dag", {
        title: "文档与评审",
        nodes: [
          { id: "write", title: "撰写说明", task: "生成文件", dependsOn: [], tools: ["write_output"], inputs: [] },
          {
            id: "check",
            title: "检查交付文件",
            task: "审核文件",
            dependsOn: ["write"],
            role: "reviewer",
            model: "gpt-oss-20b",
            tokenLimit: 50000,
          },
          { id: "extra", title: "额外检查", task: "等待取消", dependsOn: [] },
        ],
      });
      await append(1, { type: "public_text_delta", delta });
      await append(2, { type: "execution_terminal", status: "succeeded" });
    } else if (mode === "reviewer") {
      await this.ctx.storage.put("no-files:" + plan.instanceId, true);
      const { candidate, output } = await thread.reviewCandidates(ref);
      if (!candidate || JSON.parse(output).files[0]?.text !== "hello") throw Error("invalid_candidate");
      const delta = await thread.stageReview(
        ref,
        { candidate, verdict: "approve", feedback: "内容符合要求" },
        candidate,
      );
      await append(1, { type: "public_text_delta", delta });
      await append(2, { type: "execution_terminal", status: "succeeded" });
    } else if (mode === "node" && text.includes("等待取消")) {
      await append(1, { type: "activity_started", activityId: "read", label: "Reading file" });
    } else if (text === "VELA_CANARY_DAG" || text === "整理并汇总两组资料" || mode === "revise" || mode === "replan") {
      const item = (id, title, dependsOn = []) => ({ id, title, task: title + "的资料", dependsOn, inputs: dependsOn.map(p => "upstream:" + p), tools: ["write_output"] });
      const delta = await thread.stageDag(ref, mode === "revise" ? "revise_dag" : "prepare_dag", {
        title: mode === "revise" ? "调整后的资料对比" : mode === "replan" ? "重新规划资料对比" : "资料对比",
        nodes: [item("a", "收集甲"), item("b", "收集乙"), item("join", "汇总", ["a", "b"])],
      });
      await append(1, { type: "public_text_delta", delta });
      await append(2, { type: "execution_terminal", status: "succeeded" });
    } else if (mode === "node") {
      if (text.includes("汇总的资料") && !text.includes("hello")) throw Error("missing_dependency");
      await append(1, { type: "activity_started", activityId: "write", label: "写入文件" });
      await append(2, { type: "public_text_delta", delta: "子任务已完成" });
      await append(3, { type: "activity_completed", activityId: "write" });
      await append(4, { type: "output_declared", name: "hello.txt", size: 5 });
      await append(5, { type: "execution_terminal", status: "succeeded" });
    } else if (mode === "summary" || mode === "direct") {
      if (mode === "summary" && !text.includes("hello")) throw Error("missing_results");
      await append(1, {
        type: "public_text_delta",
        delta: mode === "summary" ? "已汇总子任务结果" : "直接回答。",
      });
      await append(2, { type: "execution_terminal", status: "succeeded" });
    } else {
      await append(1, { type: "public_text_delta", delta: "已收到模拟任务" });
    }
    if (text.startsWith("整理这两份素材，分别交付原图和录像。")) {
      // Exercise the real owner download route with the test's two local uploads.
      const outputs = await Promise.all(
        files.map(async (file, i) => {
          const part = await thread.inputPart(ref, "current", i, 0);
          const body = await this.env.FILES.get(part.key);
          if (body.version !== part.objectVersion || body.size > 65536) throw Error("invalid_fixture");
          const bytes = await body.arrayBuffer();
          const sha256 = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (b) =>
            b.toString(16).padStart(2, "0"),
          ).join("");
          const artifactId = plan.threadId + "." + plan.turnId + "." + i;
          const objectKey = "files/" + artifactId;
          const saved = await this.env.FILES.put(objectKey, bytes, { customMetadata: { sha256 } });
          return {
            artifactId,
            objectKey,
            objectVersion: saved.version,
            name: "交付-" + file.path.split("/").at(-1),
            size: file.size,
            sha256,
            mime: "application/octet-stream",
          };
        }),
      );
      await this.ctx.storage.put("media:" + plan.instanceId, outputs);
      for (const [i, file] of files.entries())
        await append(2 + i, {
          type: "output_declared",
          name: "交付-" + file.path.split("/").at(-1),
          size: file.size,
        });
      await append(2 + files.length, { type: "execution_terminal", status: "succeeded" });
    }
    if (text === "VELA_CANARY_FILE") {
      await new Promise((resolve) => setTimeout(resolve, 1500));
      await append(2, { type: "public_text_delta", delta: "，已生成 hello.txt" });
      await append(3, { type: "output_declared", name: "hello.txt", size: 5 });
      await append(4, { type: "execution_terminal", status: "succeeded" });
    }
    return { executionId: plan.instanceId };
  }
  async collectOutputs(plan) {
    const ref = { ...plan, executionId: plan.instanceId };
    const thread = this.ctx.exports.ThreadDO.getByName(plan.threadId);
    if (await this.ctx.storage.get("no-files:" + plan.instanceId)) return [];
    if (!plan.threadId.startsWith("node-")) {
      if ((await thread.readExecutionEnvelope(ref)).text.startsWith("之后再执行")) {
        const sha256 = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";
        const saved = await this.env.FILES.put(
          "projects/" + plan.threadId + "." + plan.turnId + ".0",
          "hello",
          { customMetadata: { sha256 } },
        );
        await thread.stageProject(
          ref,
          { files: [{ name: "src/test.ts", size: 5, mime: "text/plain", sha256 }], deleted: [] },
          [{ etag: saved.etag, objectVersion: saved.version }],
        );
        return [];
      }
      await this.ctx.exports.ThreadDO.getByName(plan.threadId).stageProject(
        ref,
        { files: [], deleted: [] },
        [],
      );
      const { text } = await thread.readExecutionEnvelope(ref);
      if (text.startsWith("整理这两份素材，分别交付原图和录像。")) {
        return this.ctx.storage.get("media:" + plan.instanceId);
      }
      if (text !== "VELA_CANARY_FILE") return [];
    }
    const artifactId = plan.threadId + "." + plan.turnId + ".0";
    const objectKey = "files/" + artifactId;
    const sha256 = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";
    const saved = await this.env.FILES.put(objectKey, "hello", { customMetadata: { sha256 } });
    return [
      {
        artifactId,
        objectKey,
        objectVersion: saved.version,
        name: "hello.txt",
        size: 5,
        sha256,
        mime: "text/plain",
      },
    ];
  }
}
