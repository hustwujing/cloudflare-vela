import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { validLookup } from "./guards.mjs";
import { check } from "./browser.mjs";
export function checkDecision({ view, plans }, choice) {
  const expected = {
    reject: [["rejected"], ["rejected"], ["prepare_dag"]],
    direct: [["completed"], ["direct"], ["prepare_dag", "message"]],
    replan: [
      ["revised", "rejected"],
      ["replan", "rejected"],
      ["prepare_dag", "prepare_dag"],
    ],
    revise: [
      ["revised", "rejected"],
      ["revising", "rejected"],
      ["prepare_dag", "revise_dag"],
    ],
  }[choice];
  check(!!expected, "unknown-choice");
  const [states, decisions, actions] = expected;
  check(
    plans.every((p, i) => p.version === i + 1 && p.turnId === view.turnId && p.run === 1),
    "plan-scope",
  );
  check(
    isDeepStrictEqual(
      plans.map((p) => p.status),
      states,
    ),
    "decision-state",
  );
  check(
    isDeepStrictEqual(
      view.nodes
        .filter((n) => n.role === "decision")
        .sort((a, b) => a.version - b.version)
        .map((n) => n.state),
      decisions,
    ),
    "decision-edge",
  );
  check(
    !view.nodes.some((n) => n.nodeId && n.startedAt) &&
      !view.rounds.some((r) => r.nodeId || r.role !== "primary" || r.adapter !== "accepted"),
    "unexpected-dispatch",
  );
  check(
    isDeepStrictEqual(
      view.rounds.map((r) => r.action),
      actions,
    ),
    "unauthorized-call",
  );
  if (actions.length === 2)
    check(
      view.nodes.some((n) => n.id === view.rounds[1].segmentId && n.mode === choice),
      "wrong-continuation",
    );
  return { plans: plans.length, calls: actions.length };
}
export function restrictedFork(view) {
  const roles = { alpha: ["ask_user", "message"], beta: ["message"], join: ["message"] };
  for (const [nodeId, actions] of Object.entries(roles)) {
    const rounds = view.rounds.filter((r) => r.nodeId === nodeId);
    check(
      isDeepStrictEqual(
        rounds.map((r) => r.action),
        actions,
      ) && rounds.every((r) => r.role === "worker" && r.adapter === "accepted"),
      "worker-scope",
    );
  }
  const primary = view.rounds.filter((r) => r.role === "primary");
  check(
    view.rounds.length === primary.length + 4 &&
      primary[0]?.action === "prepare_dag" &&
      primary.length >= 2 &&
      primary.length <= 3,
    "unexpected-primary",
  );
  const summary = primary.at(-1);
  check(
    summary.action === "message" &&
      view.nodes.some((n) => n.id === summary.segmentId && n.mode === "summary"),
    "summary-mode",
  );
  if (primary.length === 3) check(validLookup(primary[1], view, view.turnId), "summary-tool");
  const waits = view.nodes.flatMap((n) => n.waits ?? []);
  check(
    waits.length === 1 && waits[0].action === "ask_user" && waits[0].parked && waits[0].status === "answered",
    "duplicate-answer",
  );
  return { calls: view.rounds.length, answers: 1, lookups: primary.length - 2 };
}
export function fileMatches(bytes, expected) {
  check(bytes instanceof Uint8Array && bytes.length < 1024 && typeof expected === "string", "csv-size");
  const sum = (b) => createHash("sha256").update(b).digest("hex");
  const lines = Buffer.from(bytes).toString("utf8").trimEnd().split("\n");
  check(
    lines.length === 3 &&
      lines[0] === "tag,value" &&
      lines.slice(1).every((v) => /^[AB],[1-9]\d{1,2}$/.test(v)),
    "csv-shape",
  );
  check(sum(bytes) === sum(expected), "csv-digest");
  return { rows: 2, digestMatched: true };
}
// Read-only candidate browsing grants no approval. The reviewer must still
// inspect the full immutable candidate set before the bound verdict.
export function reviewSequence(rounds) {
  return (
    rounds.length >= 2 &&
    rounds.length <= 5 &&
    rounds.every(
      (r) => r.version === 1 && r.role === "reviewer" && r.nodeId === "beta" && r.adapter === "accepted",
    ) &&
    rounds.slice(0, -2).every((r) => ["list_files", "read_file"].includes(r.action)) &&
    rounds.at(-2).action === "inspect_candidates" &&
    rounds.at(-1).action === "submit_review"
  );
}
export function publicationGate({ plan, view, detail, expected }) {
  check(["held", "blocked", "approved"].includes(expected), "gate-expected");
  const author = plan.nodes.find((n) => n.id === "alpha");
  const reviewer = plan.nodes.find((n) => n.id === "beta");
  const sink = plan.nodes.find((n) => n.id === "join");
  check(
    author?.publication === expected &&
      reviewer?.role === "reviewer" &&
      reviewer.source === "candidates" &&
      isDeepStrictEqual(reviewer.dependsOn, ["alpha"]) &&
      isDeepStrictEqual(sink?.dependsOn, ["alpha"]),
    "gate-scope",
  );
  const review = view.rounds.filter((r) => r.nodeId === "beta");
  check(
    review.every(
      (r) =>
        r.role === "reviewer" &&
        ["inspect_candidates", "submit_review", "list_files", "read_file", null].includes(r.action),
    ),
    "reviewer-tool",
  );
  const downstream = view.rounds.filter((r) => r.nodeId === "join");
  if (expected !== "approved") {
    check(detail.text === "" && !detail.artifacts.length && !downstream.length, "gate-leak");
    if (expected === "blocked") check(sink.status === "skipped", "sink-not-skipped");
    return { released: false };
  }
  check(
    reviewer.status === "succeeded" &&
      reviewer.review?.verdict === "approve" &&
      /^[a-f0-9]{64}$/.test(reviewer.review.candidate),
    "verdict",
  );
  check(reviewSequence(review), "inspection");
  const reviewedAt = view.nodes.findLast((n) => n.nodeId === "beta")?.endedAt;
  const joinedAt = view.nodes.find((n) => n.nodeId === "join")?.startedAt;
  check(
    Number.isSafeInteger(reviewedAt) &&
      reviewedAt > 0 &&
      Number.isSafeInteger(joinedAt) &&
      joinedAt >= reviewedAt &&
      detail.artifacts.length === 1 &&
      author.status === "succeeded" &&
      sink.status === "succeeded" &&
      downstream.length > 0 &&
      downstream[0].startedAt >= review.at(-1).endedAt,
    "publication",
  );
  return { released: true };
}
export function deliveryAttempts(plan, view, kind) {
  const node = plan.nodes.find((n) => n.id === "alpha");
  const segments = view.nodes.filter((n) => n.nodeId === "alpha");
  const repaired = ["csv-malformed", "csv-missing"].includes(kind);
  const count = repaired ? 2 : 1;
  const reason = kind === "csv-missing" ? "delivery_missing" : "delivery_rows";
  check(
    plan.run === 1 && node.attempt === count && segments.length === count && !!node.repair === repaired,
    "attempt-count",
  );
  if (repaired) {
    check(
      node.history?.length === 1 &&
        node.history[0].error === reason &&
        node.history[0].validation === "failed" &&
        segments[0].error === reason &&
        segments[0].attempt === 1 &&
        segments[1].attempt === 2 &&
        segments[1].repair,
      "repair-evidence",
    );
  }
  const failed = kind === "csv-malformed";
  check(
    node.validation === (failed ? "failed" : "verified") &&
      segments.at(-1).validation === node.validation &&
      (failed ? node.status === "failed" && node.error === reason : node.status === "succeeded"),
    "validation",
  );
  return { attempts: count, failed };
}

export function consumerValues(text, rows) {
  const match = /^(?:A[:,=])?(\d+)[,;\n]+(?:B[:,=])?(\d+)$/.exec(
    text
      .normalize("NFKC")
      .trim()
      .replace(/[ \t\r]/g, ""),
  );
  return (
    !!match &&
    isDeepStrictEqual(
      match.slice(1),
      rows.map((r) => r[1]),
    )
  );
}

export function readyForDownload(plan, ref) {
  if (
    !ref ||
    plan.run !== 1 ||
    plan.version !== 1 ||
    plan.turnId !== ref.turnId ||
    plan.digest !== ref.digest ||
    ref.version !== 1
  )
    return false;
  const a = plan.nodes.find((n) => n.id === "alpha"),
    b = plan.nodes.find((n) => n.id === "beta");
  return (
    a?.status === "succeeded" &&
    a.validation === "verified" &&
    a.publication === "approved" &&
    a.attempt === 1 &&
    b?.role === "reviewer" &&
    isDeepStrictEqual(b.dependsOn, ["alpha"]) &&
    b.status === "succeeded" &&
    b.review?.verdict === "approve" &&
    /^[a-f0-9]{64}$/.test(b.review.candidate)
  );
}

export async function downloadCsv({
  owner,
  other,
  base,
  job,
  detail,
  plan,
  attempts,
  held,
  report,
  downloaded,
}) {
  check(detail.artifacts.length === 1, "published-file");
  const file = detail.artifacts[0];
  check(
    /^[0-9]+$/.test(file.artifactId) &&
      file.url === base + "/artifacts/" + file.artifactId + (attempts === 2 ? "?attempt=2" : "") &&
      ["report.csv", "outputs/report.csv"].includes(file.name) &&
      file.size === Buffer.byteLength(job.csv) &&
      file.sha256 === createHash("sha256").update(job.csv).digest("hex"),
    "file-receipt",
  );
  const candidate = plan.nodes.find((n) => n.id === "beta")?.review?.candidate;
  check(/^[a-f0-9]{64}$/.test(candidate), "candidate");
  const receipt = { candidate, file: structuredClone(file) };
  if (downloaded) check(isDeepStrictEqual(receipt, downloaded), "changed-download");
  await other.read(file.url, 404);
  const bytes = await owner.page.evaluate(async (path) => {
    const r = await fetch(path, { cache: "no-store", redirect: "error", signal: AbortSignal.timeout(15000) });
    if (r.status !== 200 || Number(r.headers.get("content-length")) > 1024) return [];
    return Array.from(new Uint8Array(await r.arrayBuffer()));
  }, file.url);
  report("delivery-verified", {
    attempts,
    held,
    foreign: 404,
    bytes: bytes.length,
    ...fileMatches(Buffer.from(bytes), job.csv),
  });

  return receipt;
}

export async function verifyDelivery({ owner, other, path, turnId, job, final, held, report, downloaded }) {
  const { plan, view } = final;
  const base = path + "/" + turnId + "/1/nodes/alpha";
  const detail = await owner.read(base);
  await other.read(base, 404);
  const scope = deliveryAttempts(plan, view, job.name);
  if (scope.attempts === 2) {
    const prior = await owner.read(base + "?attempt=1");
    check(!prior.artifacts.length && !prior.text, "historical-artifact");
    await owner.read(base + "/artifacts/0?attempt=1", 404);
  }
  const release = publicationGate({ plan, view, detail, expected: scope.failed ? "blocked" : "approved" });
  if (!release.released) {
    check(!view.rounds.some((r) => ["beta", "join"].includes(r.nodeId)), "invalid-published");
    await owner.read(base + "/artifacts/0", 404);
    report("delivery-blocked", scope);
    return;
  }
  await downloadCsv({
    owner,
    other,
    base,
    job,
    detail,
    plan,
    attempts: scope.attempts,
    held,
    report,
    downloaded,
  });
  if (job.name === "csv-typed") {
    const read = await owner.read(path + "/" + turnId + "/1/nodes/join");
    const calls = view.rounds.filter((r) => r.nodeId === "join").map((r) => r.action);
    check(
      isDeepStrictEqual(calls, ["read_file", "message"]) && consumerValues(read.text, job.rows),
      "csv-consumption",
    );
    check(
      isDeepStrictEqual(
        view.rounds.filter((r) => r.nodeId === "alpha").map((r) => r.action),
        ["write_output"],
      ),
      "csv-write",
    );
    report("reviewed-consumption", { read: true, matched: true });
  }
}
