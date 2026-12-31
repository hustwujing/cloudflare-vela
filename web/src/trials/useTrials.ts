import { createContext, useEffect, useRef, useState } from "react";
import { ApiError, request, sessionScope, explain, type Thread, type Turn } from "../api/client";
import { collection, transfer, type FileView } from "../api/files";
import type { Trial } from "./examples";

type Attempt = {
  creation: string;
  thread?: string;
  files: FileView[];
  summary: string;
  error?: string;
  resettable?: "expired" | "occupied" | "invalid";
  submission?: { key: string; body: { exampleId: Trial["exampleId"]; text: string; attachmentIds: string[]; firstTurnOnly: true } };
};

// Keep only acknowledged reservations for this chat. Never infer ownership
// from names in the file library after a lost reservation response.
async function prepare(sample: Trial, attempt: Attempt, signal: AbortSignal) {
  // Chat creation does not deduplicate keys. A lost creation receipt can
  // leave an empty chat, but only an acknowledged ID can reach the turn POST.
  const thread = (attempt.thread ??= (
    await request<Thread>("threads", {}, attempt.creation, signal)
  ).threadId);
  for (const [index, { name, data }] of sample.branches.entries()) {
    signal.throwIfAborted();
    if (attempt.files[index]?.status === "ready") continue;
    const source = new File([data], name);
    const file = (attempt.files[index] ??= await request<FileView>(
      collection(thread),
      { name, size: source.size },
      undefined,
      signal,
    ));
    signal.throwIfAborted();
    const ready = await transfer(thread, source, file, signal, (progress) => {
      attempt.files[index] = progress;
    });
    if (ready.status !== "ready" || ready.id !== file.id || ready.name !== name || ready.size !== source.size)
      throw Error();
    attempt.files[index] = ready;
  }
  return thread;
}

// One ledger per authenticated Workbench, shared by the home cards and book.
// Navigation aborts in-flight work but keeps keys for explicit retry.
export function useTrials(open: (id: string) => void, demo: boolean) {
  const [attempts, setAttempts] = useState(() => new Map<Trial, Attempt>());
  const [busy, setBusy] = useState<{ sample: Trial; submitting: boolean }>();
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  function cancel() {
    active.current?.abort();
    active.current = null;
    setBusy(undefined);
  }
  function reset(sample: Trial) {
    const attempt = attempts.get(sample);
    if (active.current || !attempt || (attempt.submission && !attempt.resettable)) return;
    const next = new Map(attempts);
    next.delete(sample);
    setAttempts(next);
  }
  async function launch(sample: Trial, summary: string) {
    if (active.current) return;
    const attempt: Attempt = attempts.get(sample) ?? { creation: crypto.randomUUID(), files: [], summary };
    if (attempt.resettable) return;
    const priorSubmission = !!attempt.submission;
    attempts.set(sample, attempt);
    delete attempt.error;
    const controller = (active.current = new AbortController());
    const lifetime = sessionScope(controller.signal);
    const signal = AbortSignal.any([lifetime, AbortSignal.timeout(60_000)]);
    setBusy({ sample, submitting: priorSubmission });
    try {
      const thread = await prepare(sample, attempt, signal);
      signal.throwIfAborted();
      const { key, body } = (attempt.submission ??= {
        key: crypto.randomUUID(),
        body: {
          exampleId: sample.exampleId,
          text: attempt.summary,
          attachmentIds: attempt.files.map((f) => f.id),
          firstTurnOnly: true,
        },
      });
      setBusy({ sample, submitting: true });
      await request<Turn>("threads/" + thread + "/turns", body, key, signal);
      signal.throwIfAborted();
      attempts.delete(sample);
      open(thread);
    } catch (e) {
      if (lifetime.aborted) return;
      // A later error cannot disprove a submission whose receipt was lost.
      if (!priorSubmission && !signal.aborted && e instanceof ApiError) {
        if (attempt.submission && e.status === 400 && e.code === "invalid_request") attempt.resettable = "invalid";
        if (e.status === 404) attempt.resettable = "expired";
        if (attempt.submission && e.status === 409 && e.code === "stale_generation")
          attempt.resettable = "occupied";
      }
      attempt.error = explain(e);
    } finally {
      if (active.current === controller) cancel();
    }
  }
  return { attempts, busy: busy?.sample, submitting: busy?.submitting, launch, cancel, reset, demo };
}

export const TrialContext = createContext<ReturnType<typeof useTrials> | null>(null);
