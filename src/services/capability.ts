import { z } from "zod";
import { runtimeExecutionId } from "../contracts/ids";

const id = z.string().regex(/^[\w-]{1,128}$/);
export const identitySchema = z.object({
  ownerId: id,
  threadId: id,
  turnId: id,
  generation: z.int().positive(),
  executionId: z.string(),
  sandboxGeneration: z.int().positive(),
  bootId: id,
});
const sandboxSchema = identitySchema.pick({ ownerId: true, threadId: true, sandboxGeneration: true }).strict();
export type SandboxIdentity = z.infer<typeof sandboxSchema>;
export type ExecutionIdentity = z.infer<typeof identitySchema>;
const claimsSchema = identitySchema.extend({
  kid: z.literal("v1"),
  issuedAt: z.int().positive(),
  expiresAt: z.int().positive(),
  scopes: z.array(z.enum(["events", "model","workbench","inputs","control"])).length(1),
});
export type CapabilityClaims = z.infer<typeof claimsSchema>;
export interface SecretEnv {
  VELA_CAPABILITY_KEY?: string;
}

const encoder = new TextEncoder();
function deny(): never {
  throw Error("forbidden");
}
export function signingKey(secret?: string) {
  if (!secret || secret.length < 32) deny();
  return crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
    "verify",
  ]);
}
function base64(data: Uint8Array) {
  return btoa(String.fromCharCode(...data))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}
function decode(s: string) {
  const data = Uint8Array.from(atob(s.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));
  if (base64(data) !== s) deny();
  return data;
}

export async function controlToken(key: CryptoKey, name: string, generation: number) {
  return base64(
    new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode("control:" + name + ":" + generation))),
  );
}
export async function sha256(text: string) {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(text));
  return Array.from(new Uint8Array(digest), (v) => v.toString(16).padStart(2, "0")).join("");
}

function validate(value: unknown) {
  const c = claimsSchema.safeParse(value).data;
  const now = Date.now();
  if (
    !c ||
    c.executionId !== runtimeExecutionId(c.turnId, c.generation) ||
    c.issuedAt > now ||
    c.expiresAt <= now ||
    c.expiresAt - c.issuedAt > 3600000
  )
    deny();
  return c;
}

// Compact ordered fields fit the supervisor's 512-character bearer limit.
export async function issueCapability(claims: CapabilityClaims, key: CryptoKey) {
  const c = validate(claims);
  const payload = base64(
    encoder.encode(
      JSON.stringify([
        c.kid,
        c.issuedAt,
        c.expiresAt,
        c.scopes,
        c.ownerId,
        c.threadId,
        c.turnId,
        c.generation,
        c.executionId,
        c.sandboxGeneration,
        c.bootId,
      ]),
    ),
  );
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(payload));
  const token = payload + "." + base64(new Uint8Array(signature));
  if (token.length > 512) deny();
  return token;
}
export async function verifyCapability(token: string, key: CryptoKey): Promise<CapabilityClaims> {
  try {
    if (token.length > 512 || !/^[\w-]+\.[\w-]+$/.test(token)) deny();
    const [payload, signature] = token.split(".");
    if (!(await crypto.subtle.verify("HMAC", key, decode(signature), encoder.encode(payload)))) deny();
    const [
      kid,
      issuedAt,
      expiresAt,
      scopes,
      ownerId,
      threadId,
      turnId,
      generation,
      executionId,
      sandboxGeneration,
      bootId,
    ] = JSON.parse(new TextDecoder().decode(decode(payload)));
    return validate({
      kid,
      issuedAt,
      expiresAt,
      scopes,
      ownerId,
      threadId,
      turnId,
      generation,
      executionId,
      sandboxGeneration,
      bootId,
    });
  } catch {
    return deny();
  }
}
export async function authenticate(
  request: Request,
  expected: SandboxIdentity,
  scope: "events" | "model" | "workbench" | "inputs" | "control",
  key: CryptoKey,
) {
  const bearer = request.headers.get("authorization");
  if (!bearer?.startsWith("Bearer ")) deny();
  const claims = await verifyCapability(bearer.slice(7), key);
  const identity = z.union([sandboxSchema, identitySchema.strict()]).safeParse(expected).data;
  if (
    !identity ||
    claims.scopes[0] !== scope ||
    Object.entries(identity).some(([k, v]) => claims[k as keyof ExecutionIdentity] !== v)
  )
    deny();
  return identitySchema.parse(claims);
}
// Invalid payloads return null. A failed stream read must reach the caller for retry.
export async function readJson(request: Request, limit: number) {
  if (
    !request.body ||
    request.headers.has("content-encoding") ||
    request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json"
  )
    return null;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let text = "";
  for await (const chunk of request.body) {
    limit -= chunk.length;
    if (limit < 0) return null;
    try {
      text += decoder.decode(chunk, { stream: true });
    } catch {
      return null;
    }
  }
  try {
    return JSON.parse(text + decoder.decode());
  } catch {
    return null;
  }
}
