import { continuation, interrupt, observe, readAttempts, transport, type Observation } from "../storage/model-attempts";
import { TokenBudget, usageRequest, type UsageRequest } from "../services/token-budget";
import { modelLimits, prices, estimateMaximumCost, type ModelUsage } from "../services/model-pricing";
import { DurableObject } from "cloudflare:workers";
import { z } from "zod";
import { isNode } from "../contracts/dag";
import { priority } from "../contracts/admission";
import { capacityLimits, executionLimits, trialBudget } from "../config";
import { runtimeExecutionId } from "../contracts/ids";
import { migrateCapacity } from "./capacity-schema";

const trialHold = Number(estimateMaximumCost(prices["gpt-oss-20b"], modelLimits("gpt-oss-20b")));
const id = z.string().min(1).refine(value => value.isWellFormed() && !value.includes("\0"));
const turn = z.object({ ownerId: id, threadId: id, turnId: id, generation: z.int().positive() });
const admission = turn.extend({ priority, deadline: z.int().positive() });
const order = "CASE WHEN queued_at <= ? THEN 4 ELSE priority END DESC, seq";
const model = turn.extend({ requestId: id, reservedMicroUsd: z.int().positive() });
const settlement = turn.extend({ requestId: id, actualMicroUsd: z.int().nonnegative() });

export type ContainerReservationInput = z.infer<typeof turn>;
export type CapacityReceipt = ContainerReservationInput & { reservationId: string };
export type CapacityState = { activeContainers: number };
export type ModelReservationInput = z.infer<typeof model>;
export type ModelReservation = ModelReservationInput & { day: string };
export type ModelSettlementInput = z.infer<typeof settlement>;
export type BudgetState = { day: string; userMicroUsd: number; globalMicroUsd: number };
export type ControlState = { enabled: boolean };

type ContainerRow = { ownerId: string; threadId: string; generation: number; released: number };
type ModelRow = { reservationId: string; day: string; reserved: number; actual: number | null };

export class CapacityDO extends DurableObject {
  readonly #sql: SqlStorage;
  readonly #tokens: TokenBudget;
  readonly #staging: boolean;

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    if (ctx.id.name !== "global") throw new Error("invalid_request");
    migrateCapacity(ctx.storage);
    this.#sql = ctx.storage.sql;
    this.#tokens = new TokenBudget(this.#sql);
    this.#staging = (env as { VELA_ENV?: string }).VELA_ENV === "staging";
  }

  setExecutionEnabled(enabled: boolean): ControlState {
    if (typeof enabled !== "boolean") throw new Error("invalid_request");
    this.#sql.exec("UPDATE execution_control SET enabled = ? WHERE singleton = 1", Number(enabled));
    return { enabled };
  }

  assertEnabled(trial = false) {
    this.#requireEnabled();
    if (trial) this.#trialBudget(new Date().toISOString().slice(0, 10), trialHold);
  }

  // All charges and unsettled holds share this staging DO. The original
  // trial_calls table has no request ID, so include any other model costs too.
  #trialBudget(day: string, hold: number) {
    if (!this.#staging) throw Error("execution_disabled");
    const [ledger] = this.#sql.exec<{ calls: number; requests: number; total: number }>(
      "SELECT calls,requests,total FROM trial_days WHERE day=?", day,
    );
    // Never treat a missing aggregate over existing records as an empty day.
    if (!ledger && this.#sql.exec(`
      SELECT 1 FROM trial_calls WHERE day=? UNION ALL SELECT 1 FROM model_reservations WHERE day=? LIMIT 1
    `, day, day).toArray().length) throw Error("budget_exhausted");
    const { calls: n, requests, total } = ledger ?? { calls: 0, requests: 0, total: 0 };
    const [budget] = this.#sql.exec("SELECT micro_usd FROM budgets WHERE day=? AND owner_id=''", day);
    const spent = Number(budget?.micro_usd ?? 0);
    const known = requests >= n && total === spent;
    const conservative = known ? spent : Math.max(spent, total, n * trialHold);
    const calls = (known ? trialBudget.dailyCalls : trialBudget.unreconciledCalls) - n;
    if (calls <= 0 || conservative + hold > trialBudget.dailyMicroUsd) throw Error("budget_exhausted");
    return Math.min(calls, Math.floor((trialBudget.dailyMicroUsd - conservative) / hold));
  }

  // Install a tombstone even if cancellation beat reserve-capacity.
  closeReservation(receipt: CapacityReceipt) {
    const ref = turn.parse(receipt);
    if (receipt.reservationId !== runtimeExecutionId(ref.turnId, ref.generation))
      throw Error("stale_generation");
    this.ctx.storage.transactionSync(() => {
      // A close may beat the first grant. Once the owner is known, a
      // mismatched identity must never install a tombstone over its ticket.
      const [conflict] = this.#sql.exec(`
        SELECT 1 FROM (
          SELECT owner_id,thread_id,generation FROM capacity_queue WHERE turn_id=?
          UNION ALL SELECT owner_id,thread_id,generation FROM container_reservations
            WHERE turn_id=? AND released=0
        ) WHERE owner_id!=? OR thread_id!=? OR generation<? LIMIT 1
      `, ref.turnId, ref.turnId, ref.ownerId, ref.threadId, ref.generation);
      if (conflict) throw Error("stale_generation");
      this.#sql.exec(
        `INSERT OR IGNORE INTO container_reservations(reservation_id,owner_id,thread_id,turn_id,generation,released)
        VALUES(?,?,?,?,?,1)`,
        receipt.reservationId,
        ref.ownerId,
        ref.threadId,
        ref.turnId,
        ref.generation,
      );
      this.#requireContainer(ref, true);
      this.#removeTicket(ref);
      interrupt(this.#sql, receipt.reservationId);
      this.#tokens.close(receipt.reservationId);
      this.#sql.exec(
        "UPDATE container_reservations SET released=1 WHERE reservation_id=?",
        receipt.reservationId,
      );
    });
  }

  #requireEnabled() {
    if (!this.#sql.exec("SELECT enabled FROM execution_control").one().enabled) {
      throw new Error("execution_disabled");
    }
  }

  accountPriority(ownerId: string) {
    if (!id.safeParse(ownerId).success) throw Error("invalid_request");
    const [row] = this.#sql.exec<{ priority: number }>(
      "SELECT priority FROM account_priority WHERE owner_id=?", ownerId,
    );
    return { defaultPriority: row?.priority ?? 1 };
  }

  setAccountPriority(ownerId: string, value: number) {
    if (!id.safeParse(ownerId).success || !priority.safeParse(value).success) throw Error("invalid_request");
    this.#sql.exec("INSERT OR REPLACE INTO account_priority VALUES(?,?)", ownerId, value);
    return { defaultPriority: value };
  }

  #active() {
    return this.#sql.exec<{ activeContainers: number }>(
      "SELECT count(*) AS activeContainers FROM container_reservations WHERE released=0",
    ).one();
  }

  #removeTicket(ref: ContainerReservationInput) {
    this.#sql.exec("DELETE FROM capacity_queue WHERE turn_id=? AND generation=? AND owner_id=? AND thread_id=?",
      ref.turnId, ref.generation, ref.ownerId, ref.threadId);
  }

  queuePosition(input: ContainerReservationInput): number | null {
    const ref = turn.parse(input);
    const now = Date.now();
    const [row] = this.#sql.exec<{ position: number }>(`
      SELECT position FROM (
        SELECT turn_id, generation, thread_id, row_number() OVER (ORDER BY ${order}) AS position
        FROM capacity_queue WHERE deadline>? AND owner_id=? AND (thread_id GLOB 'node-*')=?
      ) WHERE turn_id=? AND generation=? AND thread_id=?
    `, now - executionLimits.queueAgeMs, now, ref.ownerId, Number(isNode(ref.threadId)),
      ref.turnId, ref.generation, ref.threadId);
    return row?.position ?? null;
  }

  // A busy Workflow keeps a durable ticket. A synchronous caller rolls its
  // ticket back on contention, so an unobserved one-shot request never blocks.
  reserveContainer(input: ContainerReservationInput): CapacityReceipt {
    return this.#reserve(input, false)!;
  }

  waitForContainer(input: z.infer<typeof admission>, trial = false): CapacityReceipt | null {
    return this.#reserve(input, true, trial);
  }

  #reserve(input: ContainerReservationInput, wait: boolean, trial = false) {
    const ref = turn.safeParse(input).data;
    if (!ref) throw Error("invalid_request");
    const { ownerId, threadId, turnId, generation } = ref;
    const reservationId = runtimeExecutionId(turnId, generation);
    return this.ctx.storage.transactionSync(() => {
      const [latest] = this.#sql.exec<ContainerRow>(`
        SELECT owner_id AS ownerId, thread_id AS threadId, generation, released
        FROM container_reservations WHERE turn_id = ? ORDER BY generation DESC LIMIT 1
      `, turnId);
      if (latest) {
        if (latest.ownerId !== ownerId || latest.threadId !== threadId ||
            (latest.released ? generation <= latest.generation : generation !== latest.generation)) {
          throw Error("stale_generation");
        }
        if (!latest.released) return { ...ref, reservationId };
      }
      this.#requireEnabled();
      const now = Date.now();
      const ticket = wait ? admission.safeParse(input).data : {
        priority: 1, deadline: now + executionLimits.turnDurationMs,
      };
      if (!ticket) throw Error("invalid_request");
      if (ticket.deadline <= now) throw Error("stale_generation");
      this.#sql.exec(`
        INSERT OR IGNORE INTO capacity_queue(owner_id,thread_id,turn_id,generation,priority,queued_at,deadline)
        VALUES(?,?,?,?,?,?,?)
      `, ownerId, threadId, turnId, generation, ticket.priority, now, ticket.deadline);
      const [prior] = this.#sql.exec(`
        SELECT priority,deadline FROM capacity_queue
        WHERE owner_id=? AND thread_id=? AND turn_id=? AND generation=?
      `, ownerId, threadId, turnId, generation);
      if (!prior || prior.priority !== ticket.priority || prior.deadline !== ticket.deadline)
        throw Error("stale_generation");

      // Only the highest ranked *eligible* caller can claim the next slot.
      // No speculative leases are issued to sleeping or abandoned workflows.
      const limits = capacityLimits(this.#staging);
      const [head] = this.#sql.exec(`
        SELECT q.turn_id FROM capacity_queue q WHERE q.deadline>?
          AND NOT EXISTS (SELECT 1 FROM container_reservations r WHERE r.released=0 AND r.thread_id=q.thread_id)
          AND (SELECT count(*) FROM container_reservations r WHERE r.released=0 AND r.owner_id=q.owner_id
            AND (r.thread_id GLOB 'node-*')=(q.thread_id GLOB 'node-*'))
            < CASE WHEN q.thread_id GLOB 'node-*' THEN ? ELSE ? END
        ORDER BY ${order} LIMIT 1
      `, now, limits.childrenPerOwner, limits.primaryPerOwner, now - executionLimits.queueAgeMs);
      if (head?.turn_id !== turnId || this.#active().activeContainers >= limits.global) {
        if (wait) return null;
        throw Error("capacity_exhausted");
      }
      if (trial) this.#trialBudget(new Date().toISOString().slice(0, 10), trialHold);
      this.#removeTicket(ref);
      this.#sql.exec(`
        INSERT INTO container_reservations (reservation_id, owner_id, thread_id, turn_id, generation)
        VALUES (?, ?, ?, ?, ?)
      `, reservationId, ownerId, threadId, turnId, generation);
      return { ...ref, reservationId };
    });
  }

  assertReserved(input: CapacityReceipt): void {
    if (input.reservationId !== runtimeExecutionId(input.turnId, input.generation)) throw new Error("stale_generation");
    this.#requireContainer(input);
  }

  #requireContainer(ref: ContainerReservationInput, allowReleased = false) {
    const reservationId = runtimeExecutionId(ref.turnId, ref.generation);
    const [row] = this.#sql.exec(`
      SELECT released FROM container_reservations WHERE reservation_id = ? AND owner_id = ?
        AND thread_id = ? AND turn_id = ? AND generation = ?
    `, reservationId, ref.ownerId, ref.threadId, ref.turnId, ref.generation).toArray();
    if (!row || (!allowReleased && row.released)) throw new Error("stale_generation");
    return reservationId;
  }

  releaseContainer(receipt: CapacityReceipt): CapacityState {
    const ref = turn.safeParse(receipt).data;
    if (!ref) throw new Error("invalid_request");
    return this.ctx.storage.transactionSync(() => {
      const reservationId = this.#requireContainer(ref, true);
      if (receipt.reservationId !== reservationId) throw new Error("stale_generation");
      interrupt(this.#sql, receipt.reservationId);
      this.#tokens.close(reservationId);
      this.#sql.exec("UPDATE container_reservations SET released = 1 WHERE reservation_id = ? AND released = 0",
        reservationId);
      return { activeContainers: this.#active().activeContainers };
    });
  }

  #request(requestId: string, reservationId: string) {
    const [row] = this.#sql.exec<ModelRow>(`
      SELECT reservation_id AS reservationId, day, reserved, actual FROM model_reservations WHERE request_id = ?
    `, requestId).toArray();
    if (row && row.reservationId !== reservationId) throw new Error("stale_generation");
    return row;
  }

  // Counters include outstanding holds and final charges. Update both atomically
  // with the corresponding request, always on the original reservation day.
  #adjust(day: string, ownerId: string, delta: number, trial = false): BudgetState {
    const adjust = (owner: string, limit: number) => {
      const [row] = this.#sql.exec<{ micro_usd: number }>(
        "SELECT micro_usd FROM budgets WHERE day = ? AND owner_id = ?", day, owner);
      const amount = (row?.micro_usd ?? 0) + delta;
      // Refunds and idempotent settlement reads never consume capacity.
      if (delta > 0 && amount > (trial && this.#staging ? trialBudget.dailyMicroUsd : limit))
        throw Error("budget_exhausted");
      if (delta) this.#sql.exec(`
        INSERT INTO budgets (day, owner_id, micro_usd) VALUES (?, ?, ?)
        ON CONFLICT(day, owner_id) DO UPDATE SET micro_usd = excluded.micro_usd
      `, day, owner, amount);
      return amount;
    };
    return {
      day,
      userMicroUsd: adjust(ownerId, executionLimits.dailyUserMicroUsd),
      globalMicroUsd: adjust("", executionLimits.dailyGlobalMicroUsd),
    };
  }

  reserveModel(input: ModelReservationInput): ModelReservation {
    return this.#reserveModel(input, false);
  }

  // One durable permit per upstream call. Uncertain calls retain the full hold.
  claimModel(input: ModelReservationInput, trial = false): ModelReservation {
    return this.#reserveModel(input, true, trial);
  }

  #reserveModel(input: ModelReservationInput, exclusive: boolean, trial = false): ModelReservation {
    const ref = model.safeParse(input).data;
    if (!ref) throw new Error("invalid_request");
    return this.ctx.storage.transactionSync(() => this.#hold(ref, exclusive, trial));
  }

  #hold(
    ref: ModelReservationInput, exclusive: boolean, trial: boolean,
  ): ModelReservation & { remainingTrialCalls?: number } {
    const reservationId = this.#requireContainer(ref);
    const prior = this.#request(ref.requestId, reservationId);
    if (prior) {
      if (exclusive || prior.reserved !== ref.reservedMicroUsd) throw new Error("idempotency_conflict");
      return { ...ref, day: prior.day };
    }
    this.#requireEnabled();
    const day = new Date().toISOString().slice(0, 10);
    let remainingTrialCalls: number | undefined;
    if (trial) {
      const daily = this.#trialBudget(day, ref.reservedMicroUsd);
      const [turn] = this.#sql.exec<{ calls: number }>(
        "SELECT calls FROM trial_segments WHERE turn_id=?", ref.turnId,
      );
      if (!turn && this.#sql.exec("SELECT 1 FROM trial_calls WHERE turn_id=? LIMIT 1", ref.turnId).toArray().length)
        throw Error("trial_segment_exhausted");
      // Count every physical permit, including adapter-internal DAG lookups.
      // Outstanding reservations are included before deciding tool eligibility.
      remainingTrialCalls = Math.min(daily, trialBudget.segmentCalls - (turn?.calls ?? 0)) - 1;
      if (remainingTrialCalls < 0) throw Error("trial_segment_exhausted");
      this.#sql.exec("INSERT INTO trial_calls(day,turn_id) VALUES(?,?)", day, ref.turnId);
    }
    this.#adjust(day, ref.ownerId, ref.reservedMicroUsd, trial);
    this.#sql.exec(`
      INSERT INTO model_reservations (request_id, reservation_id, day, reserved) VALUES (?, ?, ?, ?)
    `, ref.requestId, reservationId, day, ref.reservedMicroUsd);
    return remainingTrialCalls === undefined ? { ...ref, day } : { ...ref, day, remainingTrialCalls };
  }

  workspaceUsage(input: Pick<ContainerReservationInput, "ownerId" | "threadId">) {
    return this.#tokens.workspace(input);
  }

  taskUsage(input: Pick<ContainerReservationInput, "ownerId" | "threadId" | "turnId">) {
    return this.#tokens.read(input);
  }

  attempts(ref: Pick<ContainerReservationInput, "ownerId" | "threadId" | "turnId">, offset: number) {
    const { ownerId, threadId, turnId } = ref;
    return { ...readAttempts(this.#sql, ownerId, threadId, turnId, offset), usage: this.taskUsage(ref) };
  }

  observeModel(input: ContainerReservationInput & { requestId: string }, update: Observation, withheld = false) {
    if (!this.#request(input.requestId, this.#requireContainer(input, true))) throw Error("not_found");
    // Only the fresh gateway permit can report a call withheld at release.
    // Settlement reconciliation and ordinary replay remain first-write-wins.
    if (withheld && update.action && update.adapter === "rejected" && update.reason === "tool_not_allowed")
      this.#sql.exec(`UPDATE model_attempts SET adapter='rejected'
        WHERE request_id=? AND action=? AND transport='native' AND status='completed' AND adapter='accepted'`,
        input.requestId, update.action);
    observe(this.#sql, input.requestId, update);
  }

  claimUsage(input: ContainerReservationInput & UsageRequest & {
    requestId: string;
    transport?: z.infer<typeof transport>;
    simulated?: boolean;
    continuation?: z.infer<typeof continuation>;
  }) {
    const ref = turn.extend({ requestId: id, ...usageRequest.shape }).safeParse(input).data;
    if (!ref) throw Error("invalid_request");
    return this.ctx.storage.transactionSync(() => {
      const reservationId = this.#requireContainer(ref);
      this.#request(ref.requestId, reservationId);
      const permit = this.#tokens.prepare(ref);
      if (permit.reused) return permit;
      // Money remains independently reserved at the existing per-model ceiling.
      const reservedMicroUsd = Number(estimateMaximumCost(prices[ref.model], modelLimits(ref.model)));
      const hold = this.#hold({ ...ref, reservedMicroUsd }, true, ref.model === "gpt-oss-20b");
      this.#tokens.reserve(ref, permit.output);
      const kind = transport.safeParse(input.transport).data;
      if (kind) this.#sql.exec(
        "INSERT INTO model_attempts(request_id,transport,simulated,continuation) VALUES(?,?,?,?)",
        ref.requestId, kind, Number(input.simulated === true), continuation.safeParse(input.continuation).data ?? null,
      );
      return hold.remainingTrialCalls === undefined
        ? permit
        : { ...permit, remainingTrialCalls: hold.remainingTrialCalls };
    });
  }

  recordUsage(input: ContainerReservationInput & { requestId: string; usage: ModelUsage | null; observation?: Observation }) {
    const ref = turn.extend({ requestId: id }).parse(input);
    return this.ctx.storage.transactionSync(() => {
      if (!this.#request(ref.requestId, this.#requireContainer(ref, true))) throw Error("not_found");
      if (input.observation) observe(this.#sql, ref.requestId, input.observation);
      const actualMicroUsd = this.#tokens.record(ref.requestId, input.usage);
      if (actualMicroUsd !== undefined) this.#settle({ ...ref, actualMicroUsd });
      return actualMicroUsd;
    });
  }

  settleModel(input: ModelSettlementInput): BudgetState {
    const ref = settlement.safeParse(input).data;
    if (!ref) throw new Error("invalid_request");
    return this.ctx.storage.transactionSync(() => {
      if (this.#tokens.hold(ref.requestId)) throw Error("invalid_request");
      return this.#settle(ref);
    });
  }

  #settle(ref: ModelSettlementInput): BudgetState {
    const prior = this.#request(ref.requestId, this.#requireContainer(ref, true));
    if (!prior) throw new Error("not_found");
    if (prior.actual !== null) {
      if (prior.actual !== ref.actualMicroUsd) throw new Error("idempotency_conflict");
      return this.#adjust(prior.day, ref.ownerId, 0);
    }
    if (ref.actualMicroUsd > prior.reserved) {
      console.error("Model charge exceeded reservation. Full hold retained.");
      throw new Error("invalid_request");
    }
    this.#sql.exec("UPDATE model_reservations SET actual = ? WHERE request_id = ?",
      ref.actualMicroUsd, ref.requestId);
    return this.#adjust(prior.day, ref.ownerId, ref.actualMicroUsd - prior.reserved);
  }
}
