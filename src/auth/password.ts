import { pbkdf2 } from "@noble/hashes/pbkdf2.js";
import { sha256 } from "@noble/hashes/sha2.js";

export interface PasswordVerifier {
  version: string;
  iterations: number;
  salt: string;
  hash: string;
}

const version = "pbkdf2-sha256-v1";
const iterations = 600_000;
const encode = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const decode = (text: string) => Uint8Array.from(atob(text), c => c.charCodeAt(0));

async function derive(password: string, salt: Uint8Array<ArrayBuffer>) {
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"],
  );
  try {
    return new Uint8Array(await crypto.subtle.deriveBits(
      { name: "PBKDF2", hash: "SHA-256", salt, iterations }, key, 256,
    ));
  } catch (error) {
    // Hosted Workers cap native PBKDF2 at 100k. Keep the v1 format and full cost.
    if (!(error instanceof DOMException && error.name === "NotSupportedError")) throw error;
    return new Uint8Array(pbkdf2(sha256, new TextEncoder().encode(password), salt, { c: iterations, dkLen: 32 }));
  }
}

export async function hashPassword(password: string): Promise<PasswordVerifier> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  return { version, iterations, salt: encode(salt), hash: encode(await derive(password, salt)) };
}

export async function verifyPassword(password: string, verifier: PasswordVerifier): Promise<boolean> {
  if (verifier.version !== version || verifier.iterations !== iterations) return false;
  let salt, expected;
  try {
    salt = decode(verifier.salt);
    expected = decode(verifier.hash);
  } catch {
    return false;
  }
  if (salt.length !== 16 || expected.length !== 32) return false;
  return crypto.subtle.timingSafeEqual(await derive(password, salt), expected);
}
