import { expect, it } from "vitest";
import { PublicRuntimeEventSchema } from "../../src/contracts/events";

it.each([
  { type: "public_text_delta", delta: "Hello" },
  { type: "activity_started", activityId: "a1", label: "Reading files" },
  { type: "activity_completed", activityId: "a1" },
  { type: "output_declared", name: "report.txt", size: 42 },
  { type: "execution_terminal", status: "succeeded" },
  { type: "execution_terminal", status: "cancelled" },
  { type: "execution_terminal", status: "failed", error: { code: "internal_error", message: "Internal error" } },
])("accepts the public $type payload", (event) => {
  expect(PublicRuntimeEventSchema.parse(event)).toEqual(event);
});

it.each([
  { type: "public_text_delta", delta: 3 },
  { type: "public_text_delta", delta: "" },
  { type: "public_text_delta", delta: "Hi", reasoning: "private" },
  { type: "activity_started", activityId: "a1", label: "Reading", command: "cat file" },
  { type: "activity_completed" },
  { type: "output_declared", name: "report.txt", size: -1 },
  { type: "execution_terminal", status: "failed" },
  { type: "execution_terminal", status: "running" },
  { type: "execution_terminal", status: "failed", error: { code: "internal_error", message: "Internal error", stack: "private" } },
  { type: "reasoning", delta: "private" },
  { type: "command_output", output: "private" },
  { type: "approval_requested" },
])("rejects invalid or private event data %#", (event) => {
  expect(PublicRuntimeEventSchema.safeParse(event).success).toBe(false);
});
