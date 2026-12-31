import { expect, it, vi } from "vitest";
import { signingKey, issueCapability, verifyCapability, authenticate } from "../../src/services/capability";

it("authenticates only canonical unexpired tokens for one exact execution and scope", async () => {
  const key = await signingKey("x".repeat(32));
  const id = {
    ownerId: crypto.randomUUID(),
    threadId: crypto.randomUUID(),
    turnId: crypto.randomUUID(),
    generation: 1,
    sandboxGeneration: 1,
    bootId: crypto.randomUUID(),
  };
  const identity = { ...id, executionId: "turn-" + id.turnId + "-g1" };
  const claims = {
    ...identity,
    kid: "v1" as const,
    issuedAt: Date.now(),
    expiresAt: Date.now() + 60000,
    scopes: ["model" as const],
  };
  const token = await issueCapability(claims, key);
  expect(token.length).toBeLessThanOrEqual(512);
  expect(await verifyCapability(token, key)).toEqual(claims);
  for (const bad of [token + "a", "a" + token, ""]) await expect(verifyCapability(bad, key)).rejects.toThrow();
  await expect(verifyCapability(token, await signingKey("y".repeat(32)))).rejects.toThrow();
  await expect(issueCapability({ ...claims, expiresAt: 1 }, key)).rejects.toThrow();
  const time = vi.spyOn(Date, "now").mockReturnValue(claims.expiresAt);
  try {
    await expect(verifyCapability(token, key)).rejects.toThrow();
  } finally {
    time.mockRestore();
  }
  const req = new Request("https://test", { headers: { authorization: "Bearer " + token } });
  await authenticate(req, identity, "model", key);
  await expect(authenticate(req, identity, "events", key)).rejects.toThrow();
  for (const patch of [
    { ownerId: "bad" },
    { threadId: "bad" },
    { turnId: "bad" },
    { generation: 2 },
    { sandboxGeneration: 2 },
    { bootId: "other" },
    { executionId: "bad" },
  ])
    await expect(authenticate(req, { ...identity, ...patch }, "model", key)).rejects.toThrow();
});
