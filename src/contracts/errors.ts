import { knownFailure, type FailureCode } from "./failures";
import { z } from "zod";

const codeSchema = z.enum([
  "invalid_request", "not_found", "internal_error", "username_taken",
  "idempotency_conflict", "stale_generation", "thread_full",
  "invalid_credentials", "unauthorized", "forbidden", "rate_limited", "trial_budget_exhausted",
]);
export type PublicErrorCode = z.infer<typeof codeSchema>;

const messages: Record<PublicErrorCode, string> = {
  invalid_request: "Invalid request",
  not_found: "Not found",
  internal_error: "Internal error",
  username_taken: "Username already taken",
  idempotency_conflict: "Idempotency key already used for a different request",
  stale_generation: "Turn generation mismatch",
  thread_full: "Too many pending turns",
  invalid_credentials: "Invalid username or password",
  unauthorized: "Authentication required",
  forbidden: "Forbidden",
  rate_limited: "Too many requests",
  trial_budget_exhausted: "Insufficient shared trial requests or cost budget. Daily reset at 00:00 UTC",
};

export const PublicErrorSchema = z
  .strictObject({
    code: codeSchema,
    message: z.string(),
  })
  .refine(({ code, message }) => message === messages[code]);

export function publicError(code: PublicErrorCode, status: number): Response {
  if (!knownFailure(code) || !Object.hasOwn(messages, code)) code = "internal_error";
  return Response.json({ code, message: messages[code] }, { status });
}

// Keep the original two-field HTTP wire contract. Internal RPC codes are
// projected here, never copied from a provider response or exception body.
const routeErrors: Partial<Record<FailureCode, [PublicErrorCode, number]>> = {
  budget_exhausted: ["trial_budget_exhausted", 429],
  trial_budget_exhausted: ["trial_budget_exhausted", 429],
  execution_disabled: ["forbidden", 403],
  forbidden: ["forbidden", 403],
  not_found: ["not_found", 404],
  invalid_request: ["invalid_request", 400],
  thread_full: ["thread_full", 429],
  idempotency_conflict: ["idempotency_conflict", 409],
  stale_generation: ["stale_generation", 409],
};
export function threadError(error: unknown) {
  const code = error instanceof Error ? error.message : undefined;
  const mapped = knownFailure(code) && routeErrors[code];
  return mapped ? publicError(...mapped) : publicError("internal_error", 500);
}
