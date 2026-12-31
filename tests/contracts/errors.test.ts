import { expect, it } from "vitest";
import { publicError, PublicErrorSchema } from "../../src/contracts/errors";

it.each([
  ["invalid_request", 400, "Invalid request"],
  ["not_found", 404, "Not found"],
  ["internal_error", 500, "Internal error"],
] as const)("returns only the public %s code and fixed message", async (code, status, message) => {
  const response = publicError(code, status);
  expect(response.status).toBe(status);
  expect(response.headers.get("content-type")).toContain("application/json");
  const body = await response.json();
  expect(body).toEqual({ code, message });
  expect(PublicErrorSchema.parse(body)).toEqual(body);
});

it.each([
  { code: "internal_error", message: "Internal error", stack: "private" },
  { code: "internal_error", message: "private details" },
  { code: "unknown", message: "Unknown error" },
  { code: "not_found" },
])("rejects invalid public error fields %#", (error) => {
  expect(PublicErrorSchema.safeParse(error).success).toBe(false);
});

it("projects only registered codes and rejects inherited names, raw diagnostics and forged policy", async () => {
  const { publicFailure } = await import("../../src/contracts/failures");
  for (const item of ["__proto__", "constructor", "private-path", new Error("forbidden"),
    { code: "plan_invalid_role", message: "secret", retryable: true }]) {
    expect(publicFailure(item)).toEqual(publicFailure("internal_error"));
  }
});
it.each([
  ["invalid_request", "input_validation", "none", "none", false],
  ["plan_invalid_role", "authorization", "none", "none", false],
  ["model_token_budget_busy", "capacity", "wait", "none", true],
  ["sandbox_unavailable", "submission", "bounded", "none", true],
  ["execution_unconfirmed", "submission", "reconcile", "unknown", false],
  ["status_unavailable", "status", "poll", "accepted", true],
  ["collection_failed", "collection", "collect", "completed", true],
  ["delivery_csv", "validation", "repair", "completed", false],
  ["stop_unconfirmed", "cleanup", "reconcile", "unknown", false],
  ["execution_cancelled", "cancellation", "none", "possible", false],
])("classifies %s", async (code, phase, retryClass, sideEffectState, retryable) => {
  const { publicFailure } = await import("../../src/contracts/failures");
  expect(publicFailure(code)).toMatchObject({
    code, phase, retryClass, sideEffectState, retryable, message: expect.stringMatching(/[一-龥]/),
    guidance: expect.stringMatching(/[一-龥]/),
  });
});
