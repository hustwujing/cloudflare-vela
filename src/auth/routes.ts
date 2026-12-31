import { z } from "zod";
import { publicError } from "../contracts/errors";
import { AuthRepository } from "../storage/auth-repository";
import { hashPassword, verifyPassword } from "./password";
import { createSession, requireIdentity, revokeSession, type Env } from "./session";

const credentials = z.strictObject({
  // Check the original characters before case folding (e.g. Kelvin sign -> k).
  username: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{2,63}$/),
  password: z.string().refine(value => {
    const length = [...value].length;
    return value.isWellFormed() && length >= 12 && length <= 256;
  }),
});

async function readCredentials(request: Request) {
  const type = request.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  if (type !== "application/json" || !request.body) return null;

  // Bound chunked requests too. 4 KiB fits even a fully escaped valid pair.
  const bytes = new Uint8Array(4096);
  let offset = 0;
  try {
    for await (const chunk of request.body) {
      if (offset + chunk.length > bytes.length) return null;
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    const json = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, offset));
    return credentials.safeParse(JSON.parse(json)).data;
  } catch {
    return null;
  }
}

export async function authRoutes(request: Request, env: Env, path: string): Promise<Response> {
  if (request.method === "GET" && path === "/api/session") {
    const headers = new Headers();
    const identity = await requireIdentity(request, env, headers);
    return Response.json(identity, { headers });
  }
  if (request.method !== "POST") return publicError("not_found", 404);
  if (path === "/api/auth/logout") {
    const cookie = await revokeSession(request, env);
    return new Response(null, { status: 204, headers: { "set-cookie": cookie } });
  }
  const register = path === "/api/auth/register";
  if (!register && path !== "/api/auth/login") return publicError("not_found", 404);

  const limiter = register ? env.REGISTER_LIMIT : env.LOGIN_LIMIT;
  const key = request.headers.get("cf-connecting-ip") || "unknown";
  if (!(await limiter.limit({ key })).success) return publicError("rate_limited", 429);

  const input = await readCredentials(request);
  if (!input) return publicError("invalid_request", 400);
  const { username, password } = input;
  const repo = new AuthRepository(env.DB);
  if (register) {
    const identity = await repo.createUser(username, await hashPassword(password));
    return identity ? Response.json(identity, { status: 201 }) : publicError("username_taken", 409);
  }

  const user = await repo.findUserByNormalizedName(username.toLowerCase());
  // Missing users still incur one full password derivation.
  if (!user) await hashPassword(password);
  if (!user || !await verifyPassword(password, user)) return publicError("invalid_credentials", 401);

  const cookie = await createSession(user.userId, env);
  return Response.json({ userId: user.userId, username: user.username }, {
    headers: { "set-cookie": cookie },
  });
}
