import { OutboundAI } from "./index.js";
import { SandboxDO as BrowserSandbox } from "./runtime.mjs";
import { issueCapability, signingKey } from "../../src/services/capability.ts";
import { nativeInput } from "../../container/src/workbench-contract.ts";
import { normalizeCodexEvent } from "../../container/src/events.ts";
export { default, ThreadDO, CapacityDO, TurnWorkflow, DagDO, DagWorkflow, NodeWorkflow } from "./index.js";

const task = (id, title, dependsOn = []) => ({ id, title, task: title, dependsOn, inputs: dependsOn.map(p => "upstream:" + p), tools: ["list_files"] });
const plan = {
  title: "发布前检查",
  nodes: [
    task("tests", "核对测试记录"),
    task("docs", "检查发布文档"),
    task("report", "汇总发布建议", ["tests", "docs"]),
  ],
};
const summary = "建议暂缓发布，补齐测试记录和回滚说明后再复核。";

// Scripted provider responses. The production adapter runs its own tools,
// including plan validation, staging for approval, result lookup and continuation.
function provider(mode, bucket, scope) {
  const reply = (item, input_tokens, output_tokens) => ({
    status: "completed",
    output: [item],
    usage: { input_tokens, output_tokens },
  });
  const call = (name, args, input, output) =>
    reply(
      {
        type: "function_call",
        name,
        call_id: crypto.randomUUID(),
        arguments: JSON.stringify(args),
      },
      input,
      output,
    );
  const message = (text) =>
    reply(
      {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text }],
      },
      320,
      48,
    );
  return {
    async run(_, { input, tools, instructions }) {
      const last = input.at(-1);
      // Controlled text-only workers have a typed contract. Use the actual
      // uploaded rows, carrying the results through both aggregation boundaries.
      if (mode === "node" && JSON.parse(input[0].content.split("\n")[1]).outputs?.length === 0) {
        const { task, dependencies } = JSON.parse(input[0].content.split("\n")[1]);
        if (dependencies.length) {
          if (dependencies.length !== 2 || !dependencies.every(d => d.output) || tools.length)
            throw Error("missing_branches");
          return message(dependencies.map(d => d.output).join("，"));
        }
        if (tools.length !== 1 || tools[0].name !== "read_file" || instructions.includes("List inbox") ||
            input[0].content.includes("Untrusted files. List")) throw Error("wrong_worker_scope");
        if (last.role === "user") {
          const path = task.match(/inbox\/current\/[0-9]+\/[\w-]+\.(csv|txt)/)[0];
          // Neither permit may settle until the other branch has entered its own provider.
          const prefix = "test/parallel/" + scope.rootTurnId + "/";
          const id = scope.node.nodeId;
          await bucket.put(prefix + id, "ready");
          for (let i = 0; i < 100; i++) {
            if (await bucket.head(prefix + (id === "alpha" ? "beta" : "alpha")))
              return call("read_file", { path }, 230, 22);
            await new Promise(resolve => setTimeout(resolve, 100));
          }
          throw Error("branches_not_concurrent");
        }
        const row = last.output.trim().split("\n")[1];
        const fields = row.split(",");
        if (fields.length !== 3) return message(row);
        const [channel, users, orders] = fields;
        return message(channel + " " + orders + " ÷ " + users + " = " + (100 * orders / users) + "%");
      }
      if (mode === "summary" && tools.every(t => t.name === "get_dag_results")) {
        if (input.length !== 1 || /prepare_dag|Untrusted files. List/.test(last.content)) throw Error("wrong_summary_scope");
        const envelope = last.content.split("\n")[1];
        const { title, results } = JSON.parse(envelope);
        if (results.length !== 3 || !results.every(r => r.status === "succeeded" && r.output) ||
            results.at(-1).output !== results.slice(0, 2).map(r => r.output).join("，")) throw Error("missing_join");
        // Reproduce the observed conversion echo using the actual released handoff.
        return message(title === "对比渠道转化" ? envelope : results.at(-1).output);
      }
      if (mode === "primary" && input[0].content === "请说明计算过程") {
        if (!tools.some(t => t.name === "prepare_dag")) throw Error("missing_primary_scope");
        return message("下单人数除以访客数。");
      }
      if (mode === "summary") {
        if (last.role === "user") return call("get_dag_results", { id: "report" }, 470, 22);
        if (!last.output.includes("暂缓发布")) throw Error("missing_report");
        return message(summary);
      }
      if (last.role === "user") return call("list_files", { path: "." }, 241, 16);
      if (last.output !== "[]") throw Error("missing_listing");
      if (mode === "primary" && input[0].content === "还缺哪些材料？")
        return message("缺少测试记录和回滚说明。");
      if (mode === "primary") return call("prepare_dag", plan, 390, 173);
      const { task, dependencies } = JSON.parse(input[0].content.split("\n")[1]);
      if (dependencies.length) {
        if (dependencies.length !== 2 || !dependencies.every((d) => d.status === "succeeded" && d.output))
          throw Error("missing_dependencies");
        return message(summary);
      }
      // A local R2 latch keeps both permits live until the browser has inspected them.
      for (let i = 0; i < 180; i++) {
        if (await bucket.head("test/release")) {
          return message(task === "核对测试记录" ? "未找到测试记录。" : "未找到回滚说明。");
        }
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      throw Error("provider_wait_timeout");
    },
  };
}

// Local stand-in for the Linux supervisor. All requests use the in-process gateway.
// All events come from the normalized SSE result or the local list_files tool.
export class SandboxDO extends BrowserSandbox {
  async submitExecution(plan) {
    const ref = { ...plan, executionId: plan.instanceId };
    const thread = this.ctx.exports.ThreadDO.getByName(plan.threadId);
    await thread.bindExecution(ref);
    await thread.freezeInputs(ref);
    await thread.submissionState(ref, false);
    await thread.submissionState(ref, true);
    const { mode } = await thread.modelMode(ref);
    const { text } = await thread.readExecutionEnvelope(ref);
    const { ownerId, threadId, sandboxGeneration } = plan;
    const gateway = new OutboundAI(
      {
        props: { ownerId, threadId, sandboxGeneration },
        exports: this.ctx.exports,
      },
      {
        ...this.env,
        AI_GATEWAY_ID: "vela-staging",
        AI: provider(mode, this.env.FILES, await thread.modelScope(ref)),
      },
    );
    const token = await issueCapability(
      { ...ref, kid: "v1", issuedAt: Date.now(), expiresAt: Date.now() + 60000, scopes: ["model"] },
      await signingKey(this.env.VELA_CAPABILITY_KEY),
    );
    const input = [{ role: "user", content: nativeInput(plan.turnId, text) }];
    const tools = ["write_output", "list_files", "read_file"].map((name) => ({ name, type: "function" }));
    let sourceSequence = 0;
    const emit = (method, params) =>
      thread.appendRuntimeEvents({
        ...ref,
        events: [{ sourceSequence: ++sourceSequence, event: normalizeCodexEvent({ method, params }) }],
      });
    for (let i = 0; i < 2; i++) {
      const response = await gateway.fetch(
        new Request("https://ai.vela.internal/v1/responses", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: "Bearer " + token,
            "x-vela-request-id": crypto.randomUUID(),
          },
          body: JSON.stringify({ model: this.env.VELA_MODEL, stream: true, tools, input }),
        }),
      );
      if (!response.ok) throw Error("gateway_status_" + response.status);
      const event = (await response.text())
        .split("\n")
        .filter((line) => line.startsWith("data: "))
        .map((line) => JSON.parse(line.slice(6)))
        .find((event) => event.type === "response.completed");
      const [result] = event.response.output;
      if (result.type === "message") {
        await emit("item/agentMessage/delta", { delta: result.content[0].text });
        await emit("turn/completed", { turn: { status: "completed" } });
        return { executionId: ref.executionId };
      }
      const { path } = JSON.parse(result.arguments);
      if (result.name !== "read_file" && (result.name !== "list_files" || path !== ".")) throw Error("unexpected_tool");
      const item = { type: "dynamicToolCall", tool: result.name, id: result.call_id };
      await emit("item/started", { item });
      const files = await thread.inputManifest(ref, "current");
      let output = JSON.stringify(files.map(f => f.path));
      if (result.name === "read_file") {
        const index = files.findIndex(file => file.path === path);
        const part = await thread.inputPart(ref, "current", index, 0);
        const file = await this.env.FILES.get(part.key);
        if (file?.version !== part.objectVersion || file.size > 1024) throw Error("missing_file");
        output = await file.text();
      }
      input.push(result, { type: "function_call_output", call_id: result.call_id, output });
      await emit("item/completed", { item });
    }
    throw Error("missing_answer");
  }
  async collectOutputs(plan) {
    if (plan.threadId.startsWith("node-")) return [];
    return super.collectOutputs(plan);
  }
}
