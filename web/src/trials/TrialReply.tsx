import { useEffect, useState } from "react";
import { request, type DagView, type NodeDetail, type NodeView } from "../api/client";
import { Reply } from "../components/Reply";
import { trials } from "./examples";

function releasedWorker(node: NodeView, index: number) {
  const history = node.history ?? [];
  const parents = index === 2 ? ["alpha", "beta"] : [];
  return (
    node.id === ["alpha", "beta", "join"][index] &&
    node.dependsOn.length === parents.length &&
    parents.every((id, i) => node.dependsOn[i] === id) &&
    node.role === "worker" &&
    node.outputs?.length === 0 &&
    node.status === "succeeded" &&
    !node.cancelling &&
    !node.publication &&
    !node.error &&
    node.validation !== "failed" &&
    node.attempt === history.length + 1 &&
    history.every((item, i) => item.attempt === i + 1)
  );
}

// Only the exact text-only template handoff is a candidate. Re-serializing
// known fields rejects extra prose, duplicate keys and unrecognized fields.
function candidate(plan: DagView, text: string) {
  const { title, version, nodes } = plan;
  if (
    !text.startsWith('{"title":') ||
    plan.status !== "completed" ||
    plan.run !== 1 ||
    version !== 1 ||
    !/^[a-f0-9]{64}$/.test(plan.digest) ||
    plan.summaryFile !== "" ||
    !trials.some((t) => t.exampleId === plan.exampleId && t.title === title) ||
    nodes.length !== 3 ||
    !nodes.every(releasedWorker)
  )
    return;
  try {
    const rows = JSON.parse(text)?.results;
    if (!Array.isArray(rows) || rows.length !== nodes.length) return;
    const results = nodes.map(({ id, status }, i) => ({ id, status, output: rows[i]?.output }));
    if (
      results.every((r) => typeof r.output === "string" && r.output.trim()) &&
      JSON.stringify({ title, version, results }) === text
    )
      return results;
  } catch {
    // Malformed JSON is still an ordinary assistant reply.
  }
}

export function TrialReply({ thread, plan, text }: { thread: string; plan: DagView; text: string }) {
  const results = candidate(plan, text);
  if (!results) return <Reply text={text} />;
  const base = `threads/${thread}/dags/${plan.turnId}/${plan.version}/nodes/`;
  const paths = plan.nodes.map((n) => base + n.id + "?attempt=" + n.attempt);
  return <CheckedReply key={[plan.digest, ...paths].join("|")} paths={paths} text={text} results={results} />;
}

function CheckedReply({
  paths,
  text,
  results,
}: {
  paths: string[];
  text: string;
  results: { output: string }[];
}) {
  const [released, setReleased] = useState<string[]>();
  // The component key binds these reads to the proposal and every current attempt.
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    Promise.all(paths.map((path) => request<NodeDetail>(path, undefined, undefined, signal)))
      .then((rows) => {
        if (!signal.aborted && rows.every((row) => row?.nextCursor === null))
          setReleased(rows.map((row) => row.text));
      })
      .catch(() => {}); // Keep the original reply on withheld or unavailable evidence.
    return () => controller.abort();
  }, []);
  if (!released?.every((row, i) => row === results[i].output)) return <Reply text={text} />;
  return (
    <>
      <div className="response">{released[2]}</div>
      <details className="trial-original">
        <summary>查看原始回复</summary>
        <code>{text}</code>
      </details>
    </>
  );
}
