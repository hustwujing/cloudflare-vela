import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import type { PageKey } from "../storage/projection-repository";

const encoder = new TextEncoder();

// The final scanned key can belong to an inaccessible object. Seal the exact
// key, with a dedicated subkey and authenticated owner/list context.
async function cursorKey(secret?: string) {
  if (!secret || secret.length < 32) throw Error("cursor_unavailable");
  const root = await crypto.subtle.importKey("raw", encoder.encode(secret), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({
    name: "HKDF", hash: "SHA-256", salt: encoder.encode("vela"), info: encoder.encode("workspace-cursor:v1"),
  }, root, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

export async function sealCursor(boundary: PageKey, context: string, secret?: string) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const payload = await crypto.subtle.encrypt({
    name: "AES-GCM", iv, additionalData: encoder.encode(context),
  }, await cursorKey(secret), encoder.encode(JSON.stringify(boundary)));
  return bytesToHex(iv) + bytesToHex(new Uint8Array(payload));
}

export async function openCursor(value: string, context: string, secret?: string): Promise<PageKey> {
  const key = await cursorKey(secret);
  try {
    const bytes = hexToBytes(value);
    const payload = await crypto.subtle.decrypt({
      name: "AES-GCM", iv: bytes.slice(0, 12), additionalData: encoder.encode(context),
    }, key, bytes.slice(12));
    return JSON.parse(new TextDecoder().decode(payload));
  } catch {
    throw Error("invalid_request");
  }
}
