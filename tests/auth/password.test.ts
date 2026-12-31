import { expect, it } from "vitest";
import { hashPassword, verifyPassword } from "../../src/auth/password";

const password = "example-🔑-password";

it("derives a v1 verifier with a fresh salt and standard PBKDF2 parameters", async () => {
  const first = await hashPassword(password);
  const second = await hashPassword(password);
  expect(first.version).toBe("pbkdf2-sha256-v1");
  expect(first.iterations).toBe(600_000);
  expect(atob(first.salt).length).toBe(16);
  expect(atob(first.hash).length).toBe(32);
  expect(first.salt === second.salt).toBe(false);
  expect(first.hash === second.hash).toBe(false);

  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password),
    "PBKDF2", false, ["deriveBits"]);
  const salt = Uint8Array.from(atob(first.salt), c => c.charCodeAt(0));
  const expected = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations: 600_000 }, key, 256);
  expect(btoa(String.fromCharCode(...new Uint8Array(expected))) === first.hash).toBe(true);
});

it("checks the exact password and rejects unsupported or malformed verifiers", async () => {
  const verifier = await hashPassword(password);
  expect(await verifyPassword(password, verifier)).toBe(true);
  expect(await verifyPassword(password + " ", verifier)).toBe(false);
  for (const invalid of [{ version: "unknown" }, { iterations: 1 }, { salt: "!" }, { hash: "" }]) {
    expect(await verifyPassword(password, { ...verifier, ...invalid })).toBe(false);
  }
});

it("accepts the same 600k verifier when the host limits WebCrypto iterations", async () => {
  const verifier = await hashPassword(password);
  const { vi } = await import("vitest");
  const limited = vi.spyOn(crypto.subtle, "deriveBits").mockRejectedValue(new DOMException("iteration cap","NotSupportedError"));
  try {
    expect(await verifyPassword(password,verifier)).toBe(true);
  } finally { limited.mockRestore(); }
}, 60000);
