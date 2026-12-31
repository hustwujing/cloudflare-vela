import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeCodexEvent as normalize } from "../src/events.ts";

test("allowlist excludes reasoning, commands, arguments and tool output", () => {
  for (const method of ["item/reasoning/textDelta", "item/commandExecution/outputDelta", "unknown"]) {
    assert.equal(normalize({ method, params: { delta: "secret" } }), null);
  }
  assert.deepEqual(
    normalize({
      method: "item/started",
      params: {
        item: {
          id: "a",
          type: "commandExecution",
          command: "secret",
        },
      },
    }),
    { type: "activity_started", activityId: "a", label: "Running command" },
  );
  assert.deepEqual(
    normalize({ method: "item/agentMessage/delta", params: { delta: "hello", raw: "secret" } }),
    {
      type: "public_text_delta",
      delta: "hello",
    },
  );
});

test("unsupported approval terminates with stable public error", () => {
  assert.deepEqual(normalize({ id: 17, method: "item/fileChange/requestApproval" }), {
    type: "execution_terminal",
    status: "failed",
    error: { code: "internal_error", message: "Internal error" },
  });
});

test("new tool activity receipts never include arguments or private output", () => {
  const item = {
    id: "cmd",
    type: "dynamicToolCall",
    tool: "run_shell",
    arguments: { command: "secret" },
    output: "private",
  };
  assert.deepEqual(normalize({ method: "item/started", params: { item } }), {
    type: "activity_started",
    activityId: "cmd",
    label: "Running command",
  });
  assert.deepEqual(normalize({ method: "item/completed", params: { item } }), {
    type: "activity_completed",
    activityId: "cmd",
  });
});
