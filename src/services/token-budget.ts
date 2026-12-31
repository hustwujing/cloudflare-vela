import { validOutputs } from "../contracts/agent-grants";
import { emptyUsage, type NodeUsage, type TaskUsage } from "../contracts/usage";
import { z } from "zod";
import { isNode, nodeId, nodeOptions, review } from "../contracts/dag";
import { supported } from "./codex-request";
import { modelLimits, prices, settleMeasuredCost, type ModelUsage } from "./model-pricing";

const limit = 2_000_000;
export const nodeAccount = z.object({
  rootThreadId: z.uuid(),
  rootTurnId: z.uuid(),
  node: z
    .strictObject({
      version: z.int().positive(),
      nodeId,
      ...nodeOptions,
      candidate: review.shape.candidate.optional(),
    })
    .refine(validOutputs)
    .refine((n) => (n.role === "reviewer") === !!n.candidate)
    .refine(n => n.role !== "reviewer" || (!n.inputs?.length && !n.tools?.length)),
});
export type NodeAccount = z.infer<typeof nodeAccount>;
const scope = nodeAccount.partial({ node: true });
export const usageRequest = z.object({
  scope,
  model: supported,
  estimatedInput: z.int().positive(),
});
export type UsageRequest = z.infer<typeof usageRequest>;
export type ModelName = UsageRequest["model"];
type Root = { ownerId: string; threadId: string; turnId: string };
type Call = Root & UsageRequest & { requestId: string };
const count = z.int().nonnegative();
const usage = z.object({ input: count, cached: count, cacheWrite: count, output: count });
const provider = z.object({
  input_tokens: count,
  output_tokens: count,
  total_tokens: count.optional(),
  // The Responses route reports inclusive input. Never mix protocols.
  cache_read_input_tokens: z.never().optional(),
  cache_creation_input_tokens: z.never().optional(),
  prompt_cache_hit_tokens: z.never().optional(),
  prompt_cache_miss_tokens: z.never().optional(),
  prompt_tokens_details: z.never().optional(),
  prompt_tokens: z.never().optional(),
  completion_tokens: z.never().optional(),
  input_tokens_details: z
    .object({ cached_tokens: count.optional(), cache_write_tokens: count.optional() })
    .optional(),
});

// Only validated terminal provider data reaches the money and token ledgers.
export function receipt(
  value: unknown,
  model: ModelName,
  outputLimit: number,
  simulated: boolean,
): ModelUsage | null {
  const parsed = provider.safeParse(value).data;
  if (!parsed) return null;
  const { input_tokens: input, output_tokens: output, input_tokens_details: details } = parsed;
  if (!input && !simulated) return null;
  if (parsed.total_tokens !== undefined && parsed.total_tokens !== input + output) return null;
  const cached = details?.cached_tokens ?? 0;
  const cacheWrite = details?.cache_write_tokens ?? 0;
  if (input > modelLimits(model).input || output > outputLimit || cached + cacheWrite > input) return null;
  return { input, cached, cacheWrite, output };
}

// Count encoded bytes conservatively, with room for provider tool/chat templates.
export function estimateInput(query: unknown, model: ModelName) {
  const size = new TextEncoder().encode(JSON.stringify(query)).length;
  return Math.min(size + 2048, modelLimits(model).input);
}

type Hold = {
  ownerId: string;
  rootThreadId: string;
  rootTurnId: string;
  version: number;
  nodeId: string;
  model: ModelName;
  estimatedInput: number;
  output: number;
};

// CapacityDO runs every mutation in the same SQLite transaction as the monetary
// reservation. Both scopes read the same rows, so counters cannot drift apart.
export class TokenBudget {
  constructor(private readonly sql: SqlStorage) {}

  #groups({ ownerId, threadId, turnId }: Omit<Root,"turnId"> & { turnId?: string }) {
    const totals = emptyUsage();
    const nodes: NodeUsage[] = [];
    const groups = this.sql.exec<NodeUsage>(
      `
      SELECT h.version, h.node_id AS nodeId, count(*) AS requests,
        sum(coalesce(r.charge, CASE WHEN e.request_id IS NOT NULL THEN estimated_input + output_limit ELSE 0 END)) consumed,
        sum(CASE WHEN r.request_id IS NULL AND e.request_id IS NULL THEN estimated_input + output_limit ELSE 0 END) pending,
        sum(CASE WHEN r.request_id IS NULL AND e.request_id IS NOT NULL THEN estimated_input + output_limit ELSE 0 END) estimated,
        coalesce(sum(r.ordinary),0) ordinary, coalesce(sum(r.cached),0) cached,
        coalesce(sum(r.cache_write),0) cacheWrite, coalesce(sum(r.output),0) output,
        coalesce(sum(r.micro_usd),0) microUsd,
        sum(CASE WHEN r.request_id IS NULL THEN m.reserved ELSE 0 END) heldMicroUsd
      FROM token_holds h JOIN model_reservations m USING(request_id)
      LEFT JOIN token_estimates e USING(request_id) LEFT JOIN token_receipts r USING(request_id)
      WHERE h.owner_id=? AND root_thread=? ${turnId === undefined ? "" : "AND root_turn=?"}
      GROUP BY h.version, h.node_id ORDER BY h.version, h.node_id
    `,
      ownerId,
      threadId,
      ...(turnId === undefined ? [] : [turnId]),
    );
    for (const group of groups) {
      for (const name of Object.keys(totals) as (keyof typeof totals)[]) totals[name] += group[name];
      if (group.nodeId) nodes.push(group);
    }
    return { totals, nodes };
  }

  workspace(ref: Pick<Root, "ownerId" | "threadId">) {
    return this.#groups({ ownerId: ref.ownerId, threadId: ref.threadId }).totals;
  }

  read(ref: Root): TaskUsage {
    const { totals, nodes } = this.#groups(ref);
    return {
      ...totals,
      turnId: ref.turnId,
      limit,
      remaining: Math.max(0, limit - totals.consumed - totals.pending),
      nodes,
    };
  }

  hold(requestId: string) {
    return this.sql
      .exec<Hold>(
        `SELECT owner_id AS ownerId, root_thread AS rootThreadId,
      root_turn AS rootTurnId, version, node_id AS nodeId, model, estimated_input AS estimatedInput,
      output_limit AS output FROM token_holds WHERE request_id=?`,
        requestId,
      )
      .toArray()[0];
  }

  prepare(ref: Call) {
    const {
      ownerId,
      scope: { rootThreadId, rootTurnId, node },
      estimatedInput,
      model,
    } = ref;
    const { nodeId = "", version = 0 } = node ?? {};
    const limits = modelLimits(model);
    if (
      estimatedInput > limits.input ||
      isNode(ref.threadId) !== !!node ||
      (!node && ref.threadId !== rootThreadId)
    )
      throw Error("invalid_request");
    const held = this.hold(ref.requestId);
    if (held) {
      if (
        held.ownerId !== ownerId ||
        held.rootThreadId !== rootThreadId ||
        held.rootTurnId !== rootTurnId ||
        held.nodeId !== nodeId ||
        held.version !== version ||
        held.model !== model ||
        held.estimatedInput !== estimatedInput
      )
        throw Error("idempotency_conflict");
      return { reused: true, output: held.output };
    }
    const root = this.read({ ownerId, threadId: rootThreadId, turnId: rootTurnId });
    const child = root.nodes.find((n) => n.nodeId === nodeId && n.version === version);
    const sublimit = node?.tokenLimit ?? limit;
    if (root.consumed + estimatedInput >= limit || (child?.consumed ?? 0) + estimatedInput >= sublimit)
      throw Error("model_token_budget_exhausted");
    const available =
      Math.min(
        limit - root.consumed - root.pending,
        sublimit - (child?.consumed ?? 0) - (child?.pending ?? 0),
      ) - estimatedInput;
    if (available < 1) throw Error("model_token_budget_busy");
    return { reused: false, output: Math.min(limits.output, available) };
  }

  reserve(ref: Call, output: number) {
    const { rootThreadId, rootTurnId, node } = ref.scope;
    this.sql.exec(
      `INSERT INTO token_holds
      (request_id,owner_id,root_thread,root_turn,version,node_id,model,estimated_input,output_limit,created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?)`,
      ref.requestId,
      ref.ownerId,
      rootThreadId,
      rootTurnId,
      node?.version ?? 0,
      node?.nodeId ?? "",
      ref.model,
      ref.estimatedInput,
      output,
      Date.now(),
    );
  }

  // A stopped execution can lose the stream callback. Its hold still counts in full.
  close(reservationId: string) {
    this.sql.exec(
      `INSERT OR IGNORE INTO token_estimates
      SELECT h.request_id, ? FROM model_reservations m JOIN token_holds h USING(request_id)
      LEFT JOIN token_receipts r USING(request_id)
      WHERE m.reservation_id=? AND r.request_id IS NULL`,
      Date.now(),
      reservationId,
    );
  }

  record(requestId: string, data: ModelUsage | null) {
    const held = this.hold(requestId);
    if (!held) throw Error("not_found");
    const [prior] = this.sql.exec(`SELECT * FROM token_receipts WHERE request_id=?`, requestId);
    if (data === null) {
      if (!prior) this.sql.exec("INSERT OR IGNORE INTO token_estimates VALUES(?,?)", requestId, Date.now());
      return;
    }
    const measured = usage.safeParse(data).data;
    if (
      !measured ||
      measured.output > held.output ||
      measured.input > modelLimits(held.model).input ||
      measured.cached + measured.cacheWrite > measured.input
    )
      throw Error("invalid_request");
    const { input, cached, cacheWrite, output } = measured;
    const ordinary = input - cached - cacheWrite;
    if (prior) {
      if (
        prior.ordinary !== ordinary ||
        prior.cached !== cached ||
        prior.cache_write !== cacheWrite ||
        prior.output !== output
      )
        throw Error("idempotency_conflict");
      return;
    }
    const charge = ordinary + output + Math.ceil(cached / 10) + Math.ceil((cacheWrite * 5) / 4);
    const actual = Number(settleMeasuredCost(prices[held.model], measured));
    this.sql.exec(
      "INSERT INTO token_receipts VALUES(?,?,?,?,?,?,?,?)",
      requestId,
      Date.now(),
      ordinary,
      cached,
      cacheWrite,
      output,
      charge,
      actual,
    );
    return actual;
  }
}
