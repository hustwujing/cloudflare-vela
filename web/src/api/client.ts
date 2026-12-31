import { failureText, publicFailure, type PublicFailure } from "../../../src/contracts/failures";
import type { FileView } from "../../../src/contracts/files";
export type User = { username: string };
export type Config = { model: string | null; demo: boolean };
export type Thread = {
  failure?: PublicFailure;
  title: string | null;
  updatedAt: number;
  threadId: string;
  activeTurnId: string | null;
  createdAt: number;
  kind: "chat" | "task";
  turnId: string | null;
  version: number;
  idle: boolean;
  unread: boolean;
  archived: boolean;
  priority: number | null;
  activity: string | null;
  decisions: number;
  deliverables: number;
  status:
    | "draft"
    | "idle"
    | "queued"
    | "running"
    | "waiting"
    | "pausing"
    | "paused"
    | "resuming"
    | "cancelling"
    | "stopped"
    | "succeeded"
    | "failed";
  admission?: { priority: number; position: number | null; status: string; error?: string };
  subtasks?: { finished: number; total: number; succeeded: number; failed: number };
  usage?: { requests: number; consumed: number };
};
export type Turn = {
  failure?: PublicFailure;
  turnId: string;
  generation: number;
  status: "active" | "running" | "queued" | "cancelling" | "cancelled" | "succeeded" | "failed";
};
export type Message = Turn & {
  createdAt?: number;
  role: "user" | "assistant";
  text: string;
  attachments?: FileView[];
  artifacts: { artifactId: string; name: string; size: number }[];
};
export type Frame = {
  failure?: PublicFailure;
  turnId: string;
  cursor: number;
  event:
    | { type: "public_text_delta"; delta: string }
    | { type: "activity_started"; activityId: string; label: string }
    | { type: "activity_completed"; activityId: string }
    | { type: "execution_terminal" | "output_declared" };
};
export class ApiError extends Error {
  readonly code: string;
  constructor(public status: number, code?: unknown) {
    super(failureText(code));
    this.code = publicFailure(code).code;
  }
}
// The session cookie is shared across tabs. Retire all work from the previous identity.
let session = new AbortController();
export function retireSession() {
  session.abort();
  session = new AbortController();
}
export function sessionScope(signal?: AbortSignal) {
  return signal ? AbortSignal.any([session.signal, signal]) : session.signal;
}
export async function request<T>(
  path: string,
  body?: unknown,
  key?: string,
  signal?: AbortSignal,
): Promise<T> {
  signal = sessionScope(signal);
  const response = await checkedFetch(
    path,
    body === undefined
      ? {}
      : {
          method: "POST",
          headers: { "Content-Type": "application/json", ...(key ? { "Idempotency-Key": key } : {}) },
          body: JSON.stringify(body),
        },
    signal,
  );
  const result = response.status === 204 ? undefined : await response.json();
  signal.throwIfAborted();
  return result;
}
export function apiFetch(path: string, init: RequestInit, signal: AbortSignal) {
  return checkedFetch(path, init, sessionScope(signal));
}
async function checkedFetch(path: string, init: RequestInit, signal: AbortSignal) {
  const response = await fetch("/api/" + path, { ...init, signal });
  signal.throwIfAborted();
  if (!response.ok) {
    if (response.status === 401 && !path.startsWith("auth/")) window.dispatchEvent(new Event("expired"));
    const error = await response.json().catch(() => null);
    throw new ApiError(response.status, error?.code);
  }
  return response;
}
export function explain(e: unknown) {
  return e instanceof ApiError ? e.message : "网络异常，请重试";
}
export async function pages<T>(path: string, field: "messages" | "events", signal: AbortSignal, after = 0) {
  const result: T[] = [];
  let cursor: string | number | null = after;
  do {
    const page: Record<typeof field, T[]> & { nextCursor: string | number | null } = await request(
      path + "?cursor=" + cursor,
      undefined,
      undefined,
      signal,
    );
    result.push(...page[field]);
    cursor = page.nextCursor;
  } while (cursor != null);
  return result;
}

import type { DagCommand, DagView } from "../../../src/contracts/dag";
export type { DagView, NodeView } from "../../../src/contracts/dag";
export type DagList = { dags: DagView[] };
export type Decision = DagCommand["action"];
export type NodeDetail = {
  nextCursor?: string | null;
  text: string;
  activities: { label: string; completed: boolean }[];
  artifacts: { artifactId: string; name: string; size: number; expiresAt: number; url: string }[];
};

// Browser wire types only. The server control module also imports native Node tools.
type Phase = "running" | "paused" | "pausing" | "stopped" | "stopping" | "resuming";
type InboxStatus = "queued" | "pending" | "unknown" | "applied" | "delivered" | "failed";
export type ControlAction =
  | { action: "pause" | "resume" | "stop" }
  | { action: "approve" | "deny"; id: string }
  | { action: "answer"; id: string; text: string };
export type Card = {
  id: string;
  status: "pending" | "expired" | "approved";
  expiresAt: number | null;
  node?: { turnId: string; version: number; id: string };
  request:
    | { name: "ask_user"; arguments: { question: string; choices: string[] } }
    | { name: "run_shell" | "npm_ci" | "npm_install" | "https_get"; arguments: Record<string, string> };
};

export type ControlView = {
  phase: Phase;
  epoch: number;
  cards: Card[];
  inbox: { id: string; kind: "steer" | "queue" | "group"; status: InboxStatus; createdAt: number }[];
};
