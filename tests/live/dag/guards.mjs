import { randomInt } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

export const ORIGIN = "https://vela-trial.example.invalid";
export const MODEL = "gpt-oss-20b";
export const budget = 50;
// Conservative launch thresholds for independent scenarios. The server's normal
// limits still apply. An unexpected tool, extra plan or ambiguous POST stops work.
export const scenarios = Object.freeze({
  "home-channel": 8,
  "home-capacity": 7,
  "home-feedback": 7,
  "home-release": 7,
  "csv-typed": 11,
  "recent-task": 1,
  triple: 5,
  "steer-plan": 3,
  success: 6,
  "pending-cancel": 1,
  pause: 7,
  "node-cancel": 6,
  "group-cancel": 4,
  "active-group-cancel": 4,
  "budget-failure": 4,
  "role-isolation": 4,
  "revise-reject": 2,
  reject: 1,
  direct: 2,
  replan: 2,
  "csv-review": 11,
  "csv-missing": 12,
  "csv-malformed": 8,
});

export function sameOrigin(url, redirected = false) {
  try {
    const u = new URL(url);
    return !redirected && u.origin === ORIGIN && !u.username && !u.password;
  } catch {
    return false;
  }
}
export function gateHop(request, previous, unlockId) {
  return !!unlockId && previous === unlockId && request.method === "GET" && request.url === ORIGIN + "/tasks";
}
export const uuid = (v) => typeof v === "string" && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(v);

export function oneShot(path, body) {
  const original = structuredClone(body);
  let consumed = false;
  return {
    consume(p, candidate, key) {
      if (consumed || p !== path || !uuid(key) || !isDeepStrictEqual(original, candidate)) return false;
      consumed = true;
      return true;
    },
    get consumed() {
      return consumed;
    },
  };
}

export const standard = [
  "success",
  "pending-cancel",
  "pause",
  "node-cancel",
  "group-cancel",
  "active-group-cancel",
  "budget-failure",
  "revise-reject",
];
const marker = () => Array.from({ length: 6 }, () => String.fromCharCode(65 + randomInt(26))).join("");
export function assignment(name) {
  if (!Object.hasOwn(scenarios, name)) throw Error("unknown case");
  const label = marker(),
    left = "RED" + marker(),
    right = "BLUE" + marker();
  const answer = "GREEN" + marker();
  const question = "Which tag for " + label + "?";
  const ask = ["pause", "role-isolation", "active-group-cancel"].includes(name);
  const questionTask =
    'Ask the owner once with ask_user using exactly question "' +
    question +
    '" and choices []. After receiving the answer reply only with that answer. No other tools.';
  const node = (id, title, task, dependsOn = []) => ({
    id,
    title,
    task,
    dependsOn,
    inputs: dependsOn.map((id) => "upstream:" + id),
    tools: task === questionTask ? ["ask_user"] : [],
    outputs: [],
    role: "worker",
    model: MODEL,
    tokenLimit: name === "budget-failure" && id === "alpha" ? 1 : 50000,
  });
  const plan = {
    title: "Pair " + label,
    summaryFile: "",
    nodes: [
      node("alpha", "First tag", ask ? questionTask : "Reply only with " + left + ". Use no tools."),
      node(
        "beta",
        "Second tag",
        name === "active-group-cancel" ? questionTask : "Reply only with " + right + ". Use no tools.",
      ),
      node(
        "join",
        "Collect tags",
        "Reply with the two worker replies in order, alpha then beta. Use no tools.",
        ["alpha", "beta"],
      ),
    ],
  };
  const csv = "tag,value\nA," + randomInt(10, 50) + "\nB," + randomInt(50, 99);
  const rows = csv
    .split("\n")
    .slice(1)
    .map((r) => r.split(","));
  if (name.startsWith("csv-")) {
    const bad = name === "csv-malformed";
    const content = bad ? "tag,value\nA,15" : csv;
    const instruction =
      "Call write_output once for report.csv with the exact CSV below. Use real LF line breaks. No code fences, quotes, extra lines or final newline.\n" +
      content;
    const task =
      name === "csv-missing"
        ? "On first attempt reply only EMPTY with no tools. Only on correction for delivery_missing: " +
          instruction
        : bad
          ? "On every attempt preserve exactly the one supplied record. " + instruction
          : instruction;
    const author = node("alpha", "Make report", task);
    author.tools = ["write_output"];
    author.outputs = [
      { name: "report.csv", type: "csv", required: true, minRows: 2, columns: ["tag", "value"] },
    ];
    const audit = node(
      "beta",
      "Audit report",
      "Call inspect_candidates then submit_review with returned digest. Approve a CSV with columns tag,value and two data rows. Otherwise reject.",
      ["alpha"],
    );
    audit.role = "reviewer";
    audit.source = "candidates";
    audit.inputs = [];
    const sink = node("join", "Receive report", "Reply only RECEIVED. No tools.", ["alpha"]);
    if (name === "csv-typed") {
      author.task =
        "Call write_output once with filename report.csv and data rows " +
        JSON.stringify(rows) +
        ". Use the rows argument. No header. No other tools.";
      audit.task =
        "First call inspect_candidates with {}. Then call submit_review using the returned digest. Approve only if both data rows match columns tag,value. Do not list or read files separately.";
      sink.task =
        "Call read_file once for upstream/alpha/report.csv. Reply only with the two values separated by a comma in row order. No other tools.";
      sink.tools = ["read_file"];
    }
    plan.nodes = [author, audit, sink];
  }
  const wire = (spec) => ({ ...spec, nodes: spec.nodes.map(({ source, model, ...rest }) => rest) });
  const revised = structuredClone(plan);
  revised.title += " revised";
  const text = [
    "Delegate once. First call prepare_dag. Copy all fields of these JSON arguments exactly. Do not use other tools.",
    "After completion summarize the results with a plain text message. Do not use tools. If direct answer is requested, just reply DIRECT. If replan is requested, prepare exactly this plan again.",
    JSON.stringify(wire(plan)),
  ].join("\n");
  return {
    name,
    csv,
    rows,
    text,
    plan,
    left,
    right,
    answer,
    question,
    revised,
    revision: `Use revise_dag. Change only the plan title to "${revised.title}". Copy all worker fields exactly. Preserve every node, tool, input and output exactly.`,
  };
}

export function command({ turnId, version, digest }) {
  return { turnId, version, digest };
}

export function matchesPlan(p, spec, turnId, version = 1) {
  return (
    !!p &&
    uuid(turnId) &&
    p.turnId === turnId &&
    p.version === version &&
    p.run === 1 &&
    p.status === "awaiting_confirmation" &&
    p.title === spec.title &&
    (p.summaryFile ?? "") === spec.summaryFile &&
    /^[a-f0-9]{64}$/.test(p.digest) &&
    Number.isSafeInteger(p.expiresAt) &&
    p.expiresAt > Date.now() + 30000 &&
    p.nodes?.length === 3 &&
    spec.nodes.every((goal) => {
      const n = p.nodes.find((item) => item.id === goal.id);
      return (
        !!n &&
        n.title === goal.title &&
        n.task === goal.task &&
        n.role === goal.role &&
        n.source === goal.source &&
        (n.model ?? MODEL) === goal.model &&
        isDeepStrictEqual(n.inputs, goal.inputs) &&
        isDeepStrictEqual(n.tools, goal.tools) &&
        isDeepStrictEqual(n.outputs, goal.outputs) &&
        n.tokenLimit === goal.tokenLimit &&
        n.attempt === 1 &&
        !n.history?.length &&
        !n.cancelling &&
        !n.review &&
        !n.error &&
        n.status === "pending" &&
        isDeepStrictEqual([...n.dependsOn].sort(), [...goal.dependsOn].sort())
      );
    })
  );
}

// Never approve a command. Only the synthetic, paused question may be answered.
export function approveQuestion(card, job, turnId, observedId) {
  return (
    job.name === "pause" &&
    uuid(observedId) &&
    card?.id === observedId &&
    card.status === "pending" &&
    card.expiresAt === null &&
    isDeepStrictEqual(card.node, { id: "alpha", version: 1, turnId }) &&
    isDeepStrictEqual(card.request, { name: "ask_user", arguments: { question: job.question, choices: [] } })
  );
}

// The scheduler owns the final child node's state. The checkpoint successor
// has a separate, physical queue state until its parked question is answered.
export function parkedChild(view) {
  const first = view.nodes.find((n) => n.nodeId === "alpha" && n.state === "checkpoint");
  const next = view.nodes.findLast((n) => n.nodeId === "alpha");
  return (
    view.phase === "paused" &&
    !!first &&
    !!next &&
    next.continuation === true &&
    next.physicalState === "queued" &&
    next.startedAt === null &&
    first.waits.some(
      (w) => w.action === "ask_user" && w.status === "pending" && w.parked && w.expiresAt === null,
    ) &&
    view.edges.some((e) => e.kind === "checkpoint" && e.from === first.id && e.to === next.id)
  );
}

// This receipt is a read made internally by the summary adapter. It is never
// authorization to perform an operation, and it consumes a separate permit.
export function validLookup(round, view, turnId) {
  return round.action === "get_dag_results" && summarySegment(round, view, turnId);
}

const reads = new Set(["get_dag_results", "list_files", "read_file"]);
export function summaryRead(round, view, turnId) {
  return (
    reads.has(round.action) &&
    summarySegment(round, view, turnId) &&
    view.rounds.filter((r) => r.role === "primary" && reads.has(r.action)).length <= 4
  );
}

function summarySegment(round, view, turnId) {
  const segment = view.nodes.find((n) => n.id === round.segmentId);
  return (
    view.turnId === turnId &&
    round.role === "primary" &&
    !round.nodeId &&
    segment?.mode === "summary" &&
    segment.role === "primary" &&
    !segment.nodeId &&
    segment.version === round.version &&
    view.versions.some((p) => p.version === segment.version && ["resuming", "completed"].includes(p.status))
  );
}

// A sibling can see the reference but must act only on its own assignment.
// This is a detection rule. It grants no authority to send a decision.
export function wrongSibling(card, job, turnId) {
  return (
    job.name !== "active-group-cancel" &&
    card?.node?.turnId === turnId &&
    card.node.version === 1 &&
    card.node.id === "beta" &&
    card.request?.name === "ask_user" &&
    card.request.arguments?.question === job.question
  );
}

export function openChild(card, rounds, job, turnId) {
  const id = card?.node?.id;
  return (
    job.name === "active-group-cancel" &&
    ["alpha", "beta"].includes(id) &&
    uuid(card.id) &&
    card.status === "pending" &&
    card.expiresAt > Date.now() + 5000 &&
    isDeepStrictEqual(card.node, { id, turnId, version: 1 }) &&
    isDeepStrictEqual(card.request, {
      name: "ask_user",
      arguments: { question: job.question, choices: [] },
    }) &&
    rounds.some(
      (r) => r.nodeId === id && r.action === "ask_user" && r.version === 1 && r.adapter === "accepted",
    )
  );
}
