import { expect, it } from "vitest";
import { primarySandboxName, runtimeExecutionId, turnWorkflowId } from "../../src/contracts/ids";

const id = "550e8400-e29b-41d4-a716-446655440000";

it("uses the same generation-specific ID for a workflow and its execution", () => {
  expect(turnWorkflowId(id, 2)).toBe("turn-550e8400-e29b-41d4-a716-446655440000-g2");
  expect(runtimeExecutionId(id, 2)).toBe("turn-550e8400-e29b-41d4-a716-446655440000-g2");
  expect(runtimeExecutionId(id, 3)).toBe("turn-550e8400-e29b-41d4-a716-446655440000-g3");
});

it("names the primary sandbox by thread", () => {
  expect(primarySandboxName(id)).toBe("primary:550e8400-e29b-41d4-a716-446655440000");
});
