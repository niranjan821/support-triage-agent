// advanceRun: the agent loop as a function that does as much as it can, saves
// after every step, and returns. Any runner can call it for any run: all the
// state it needs is in the database.
//
//   1. claim the lease (someone else has it: return null)
//   2. finish a turn that was in progress, skipping tool calls already done
//   3. loop: model call → checkpoint → each tool call → checkpoint → next step
//   4. a call needs a human: run the turn's reads, HOLD its low-risk writes, then PAUSE
//      (awaiting_approval, lease released, approvals saved) and return. decide() resumes
//      it later; held writes run only if every approval in the turn was approved.
//   5. finish: done | step_limit | token_limit | failed
//
// While it runs, a heartbeat renews the lease. If the lease is lost (another
// runner took over), the heartbeat cancels the step and nothing more is saved.
//
// Design: docs/design/pausable-runs.md
import type { Db } from "../db/client.js";
import { audit, type AuditEvent } from "../agent/audit.js";
import type { ModelClient, ToolSpec } from "../agent/model.js";
import { supportsIdempotency, type ToolExecutor } from "../agent/tools.js";
import { DEFAULT_LIMITS, isWriteTool, needsApproval, type Limits } from "../policy.js";
import { insertApprovals, listApprovals, type Approval, type NewApproval } from "./approvals.js";
import { claimLease, isFinal, LEASE_SECONDS, LeaseLostError, newLeaseOwner, pauseOrFinish, recordFailure, renewLease, saveCheckpoint } from "./store.js";
import type { Run, RunChanges } from "./types.js";

export interface ToolCallRecord {
  tool: string;
  args: Record<string, unknown>;
  write: boolean;
  // auto = read, policy = low-risk write, skipped = a held write that didn't run because
  // another action in its turn was rejected or expired
  approval: "auto" | "policy" | "approved" | "rejected" | "expired" | "skipped";
  result: string;
}

/**
 * A model turn whose tool calls are being run. Saved in runs.pending_turn so a
 * crash mid-turn resumes with only the calls that aren't done yet.
 *   pending → executing (writes only, saved BEFORE the write runs) → done
 *   pending → awaiting (a human must decide; the run pauses) → executing → done, or → done as an error result
 *   pending → held (a low-risk write in a turn that needs a human) → executing → done, or → done as skipped
 */
export interface PendingCall {
  index: number;
  id?: string;
  name: string;
  args: Record<string, unknown>;
  state: "pending" | "awaiting" | "held" | "executing" | "done";
  write?: boolean;
  warnings?: string[];
  approval?: ToolCallRecord["approval"];
  result?: string;
}
export interface PendingTurn {
  step: number;
  calls: PendingCall[];
}

export interface AdvanceDeps {
  model: ModelClient;
  tools: ToolExecutor;
  limits?: Limits;
  onEvent?: (e: { kind: "tool" | "thinking" | "text"; text: string }) => void;
  leaseSeconds?: number;
}

type FinalStatus = "done" | "failed" | "step_limit" | "token_limit";

/** Advance a run as far as it can go. Returns the run as saved, or null if another runner has it. */
export async function advanceRun(db: Db, runId: string, deps: AdvanceDeps): Promise<Run | null> {
  const leaseSeconds = deps.leaseSeconds ?? LEASE_SECONDS;
  const claimed = await claimLease(db, runId, newLeaseOwner(), leaseSeconds);
  if (!claimed) return null;
  return new Runner(db, claimed, deps, leaseSeconds).advance();
}

class Runner {
  private readonly abort = new AbortController();
  private readonly limits: Limits;
  private events: AuditEvent[] = []; // saved with the next checkpoint
  private specs: ToolSpec[] = [];
  private toolByName = new Map<string, ToolSpec>();

  constructor(
    private readonly db: Db,
    private run: Run,
    private readonly deps: AdvanceDeps,
    private readonly leaseSeconds: number,
  ) {
    this.limits = deps.limits ?? DEFAULT_LIMITS;
  }

  async advance(): Promise<Run | null> {
    const heartbeat = this.startHeartbeat();
    try {
      // The model must see the same tools the run started with. If one has disappeared, stop.
      const available = new Map(this.deps.tools.tools.map((t) => [t.name, t]));
      const missing = this.run.toolsOffered.filter((n) => !available.has(n));
      if (missing.length) return await this.end("failed", "", { error: `Tools no longer available: ${missing.join(", ")}` });
      this.specs = this.run.toolsOffered.map((n) => available.get(n)!);
      this.toolByName = new Map(this.specs.map((t) => [t.name, t]));

      for (;;) {
        if (this.run.pendingTurn) {
          if ((await this.finishTurn()) !== "finished") return this.run; // paused for a human, or the turn ended the run
          if (this.run.totalTokens > this.limits.maxTokensPerRun) {
            this.emit({ type: "guardrail", step: this.run.step, rule: "token_budget", detail: `${this.run.totalTokens} > ${this.limits.maxTokensPerRun}` });
            return await this.end("token_limit", "Stopped: token budget for this run was used up.");
          }
          continue;
        }
        if (this.run.step >= this.limits.maxSteps) {
          this.emit({ type: "guardrail", step: this.run.step, rule: "step_limit", detail: String(this.limits.maxSteps) });
          return await this.end("step_limit", "Stopped: reached the maximum number of steps.");
        }
        await this.modelStep();
        if (isFinal(this.run)) return this.run;
      }
    } catch (err) {
      // Lost the lease: another runner owns the run now. Drop everything, save nothing.
      if (err instanceof LeaseLostError || this.abort.signal.aborted) return null;
      // Anything else (e.g. the model API down after all retries) is treated like a crash:
      // the run stays at its last checkpoint. Save why and release the lease, so the sweep
      // can retry it straight away; after MAX_ATTEMPTS it gives up with this error.
      await recordFailure(this.db, this.run, err instanceof Error ? err.message : String(err)).catch(() => {});
      throw err;
    } finally {
      clearInterval(heartbeat);
    }
  }

  /** Renew the lease a few times per lease period, so a slow step isn't taken over. */
  private startHeartbeat() {
    const timer = setInterval(async () => {
      try {
        if (!(await renewLease(this.db, this.run, this.leaseSeconds))) this.abort.abort(new LeaseLostError(this.run.id, this.run.leaseOwner));
      } catch {
        // A failed heartbeat (database blip) isn't a lost lease: the next one tries again.
      }
    }, (this.leaseSeconds * 1000) / 3);
    timer.unref?.();
    return timer;
  }

  private checkLease() {
    if (this.abort.signal.aborted) throw new LeaseLostError(this.run.id, this.run.leaseOwner);
  }

  private emit(e: AuditEvent) {
    this.events.push(e);
  }

  private flushAudit(events: AuditEvent[]) {
    for (const e of events) audit(this.run.id, e); // legacy logs/audit.jsonl, written only once the save succeeded
  }

  /** Checkpoint: save progress and the events since the last save, renew the lease. */
  private async save(changes: RunChanges) {
    this.checkLease();
    const events = this.events;
    this.events = [];
    this.run = await saveCheckpoint(this.db, this.run, changes, events.map(toRunEvent), this.leaseSeconds);
    this.flushAudit(events);
  }

  private async end(status: FinalStatus, answer: string, changes: RunChanges = {}): Promise<Run> {
    this.checkLease();
    const totalTokens = changes.totalTokens ?? this.run.totalTokens;
    const steps = changes.step ?? this.run.step;
    this.emit({ type: "run_end", status, steps, totalTokens, ms: Date.now() - this.run.createdAt.getTime() });
    const events = this.events;
    this.events = [];
    this.run = await pauseOrFinish(this.db, this.run, status, { ...changes, answer, pendingTurn: null }, events.map(toRunEvent));
    this.flushAudit(events);
    return this.run;
  }

  /** One model call. Saves the turn before any tool runs, so a crash here never repeats the call. */
  private async modelStep() {
    const step = this.run.step + 1;
    const t0 = Date.now();
    const turn = await this.deps.model.generate({
      system: this.run.systemPrompt,
      contents: this.run.contents,
      tools: this.specs,
      signal: this.abort.signal,
    });
    this.checkLease();
    const totalTokens = this.run.totalTokens + turn.usage.totalTokens;
    this.emit({
      type: "model_call",
      step,
      model: turn.model,
      inputTokens: turn.usage.inputTokens,
      outputTokens: turn.usage.outputTokens,
      ms: Date.now() - t0,
      // What the model said this turn (its reasoning, or the final answer), for the live view.
      ...(turn.text ? { text: clip(turn.text, MODEL_TEXT_LIMIT) } : {}),
    });

    if (!turn.content) {
      await this.end("done", "(model returned no content)", { step, totalTokens });
      return;
    }
    const contents = [...this.run.contents, turn.content];
    if (turn.calls.length === 0) {
      await this.end("done", turn.text, { step, totalTokens, contents });
      return;
    }
    if (turn.text) this.deps.onEvent?.({ kind: "thinking", text: turn.text });
    const pendingTurn: PendingTurn = {
      step,
      calls: turn.calls.map((c, index) => ({ index, id: c.id, name: c.name, args: c.args, state: "pending" })),
    };
    await this.save({ step, totalTokens, contents, pendingTurn });
  }

  /**
   * Run every call in the saved turn that isn't done, then send all results to the model as one message.
   * Calls that need a human are marked 'awaiting'. If any call in the turn needs a human, its low-risk
   * writes are 'held' too: the model asked for them as one plan, so none of it changes the CRM until a
   * person has decided. Reads still run. Then the run pauses.
   * On resume, awaiting calls are settled by their decisions: approved ones run, the others become error
   * results. Held writes are settled in their place in the turn: they run only if every decision in
   * the turn was an approval, and are skipped (the model is told why) if any was refused.
   */
  private async finishTurn(): Promise<"finished" | "paused" | "ended"> {
    const turn = structuredClone(this.run.pendingTurn) as PendingTurn;
    let decisions: Map<number, Approval> | undefined; // this turn's approvals, loaded once when needed
    for (const call of turn.calls) {
      if (call.state === "done") continue;
      if (call.state === "executing" && call.write) {
        // Interrupted mid-write: the write may or may not have happened.
        const tool = this.toolByName.get(call.name);
        if (tool && supportsIdempotency(tool)) {
          // The tool dedupes by key, and the retry sends the same key: if the write
          // happened, the tool returns the first result instead of writing again.
          this.emit({ type: "guardrail", step: turn.step, rule: "write_retried_with_key", detail: call.name });
          await this.execute(turn, call, call.approval as "policy" | "approved");
          continue;
        }
        // The tool can't dedupe, so we can't tell and mustn't guess: don't retry, stop safely.
        this.emit({ type: "guardrail", step: turn.step, rule: "write_interrupted", detail: call.name });
        await this.end("failed", "", {
          error: `Stopped safely: ${call.name} (step ${turn.step}) was interrupted and may or may not have run. It was not retried; check the case by hand.`,
        });
        return "ended";
      }
      if (call.state === "awaiting") {
        decisions ??= new Map((await listApprovals(this.db, { runId: this.run.id, step: turn.step })).map((a) => [a.callIndex, a]));
        const decided = decisions.get(call.index);
        if (decided && decided.status !== "pending") await this.settleDecided(turn, call, decided);
        continue; // still undecided: keep waiting
      }
      if (call.state === "held") {
        decisions ??= new Map((await listApprovals(this.db, { runId: this.run.id, step: turn.step })).map((a) => [a.callIndex, a]));
        const undecided = turn.calls.some((c) => c.state === "awaiting" && (decisions!.get(c.index)?.status ?? "pending") === "pending");
        if (undecided) continue; // keep holding
        const refused = [...decisions.values()].some((a) => a.status === "rejected" || a.status === "expired");
        if (refused) await this.skipHeld(turn, call);
        else await this.runCall(turn, call, { release: true }); // still checked: a read in this turn may have flagged an injection
        continue;
      }
      await this.runCall(turn, call); // a read left 'executing' is simply run again: reads are harmless
    }

    // Still waiting for someone (or, rarely, a released held write now needs a human
    // because a read in this turn flagged an injection): pause.
    const waiting = turn.calls.filter((c) => c.state === "awaiting");
    if (waiting.length) {
      await this.pause(turn, waiting.filter((c) => !decisions?.has(c.index)));
      return "paused";
    }

    const results = turn.calls.map((c) => ({ id: c.id, name: c.name, result: c.result ?? "" }));
    await this.save({ contents: [...this.run.contents, this.deps.model.toolResultsMessage(results)], pendingTurn: null });
    return "finished";
  }

  /**
   * Pause: save the turn, insert one approval per waiting call, set 'awaiting_approval' and
   * release the lease, all in one transaction. After this, no process holds anything for the run.
   */
  private async pause(turn: PendingTurn, needRows: PendingCall[]) {
    this.checkLease();
    const held = turn.calls.filter((c) => c.state === "held").map((c) => c.name);
    if (held.length && needRows.length) this.emit({ type: "writes_held", step: turn.step, tools: held });
    const audits = this.events;
    this.events = [];
    const runEvents = audits.map(toRunEvent);
    const fresh: NewApproval[] = needRows.map((c) => ({ step: turn.step, callIndex: c.index, callId: c.id, tool: c.name, args: c.args, warnings: c.warnings ?? [] }));
    const waitingFor = turn.calls.filter((c) => c.state === "awaiting").length;

    this.run = await pauseOrFinish(this.db, this.run, "awaiting_approval", { pendingTurn: turn }, runEvents, async (tx) => {
      // Runs inside the pause transaction, before its events are written, so these events go in with it.
      for (const a of await insertApprovals(tx, this.run.id, fresh)) {
        const e: AuditEvent = { type: "approval_requested", step: turn.step, approvalId: a.id, tool: a.tool, expiresAt: a.expiresAt.toISOString() };
        audits.push(e);
        runEvents.push(toRunEvent(e));
      }
      const paused: AuditEvent = { type: "run_paused", step: turn.step, waitingFor };
      audits.push(paused);
      runEvents.push(toRunEvent(paused));
    });
    this.flushAudit(audits);
  }

  /**
   * A call nobody has asked about yet: run it, mark it 'awaiting' if a human must decide, or 'held'
   * if it's a low-risk write in a turn that waits for a human. `release` runs a held write once its
   * turn is decided (it still goes to a human if it now needs one).
   */
  private async runCall(turn: PendingTurn, call: PendingCall, { release = false } = {}) {
    const { name, args } = call;
    const tool = this.toolByName.get(name);
    if (!tool) {
      // The model asked for a tool it wasn't given (e.g. a write in readonly mode).
      this.emit({ type: "guardrail", step: turn.step, rule: "unknown_tool", detail: name });
      Object.assign(call, { state: "done", result: JSON.stringify({ error: `Tool ${name} is not available` }) });
      await this.save({ pendingTurn: turn });
      this.deps.onEvent?.({ kind: "tool", text: `${name}(${JSON.stringify(args)}) ` });
      return;
    }

    const write = isWriteTool(tool);
    if (this.needsHuman(call)) {
      const warnings = this.run.suspectedInjection ? ["This case contains a suspected prompt injection. Check this action is what the case really needs."] : [];
      Object.assign(call, { state: "awaiting", write, warnings }); // saved with the pause
      return;
    }
    if (write && !release && this.turnNeedsHuman(turn)) {
      Object.assign(call, { state: "held", write }); // saved with the pause
      return;
    }
    await this.execute(turn, call, write ? "policy" : "auto"); // policy = low-risk write, allowed without a human
  }

  private needsHuman(call: PendingCall) {
    const tool = this.toolByName.get(call.name);
    return !!tool && needsApproval(tool, { args: call.args, suspectedInjection: this.run.suspectedInjection });
  }

  /** Does any call in this turn wait for a person? Looks ahead, because the model may list the low-risk write first. */
  private turnNeedsHuman(turn: PendingTurn) {
    return turn.calls.some((c) => c.state === "awaiting" || (c.state === "pending" && this.needsHuman(c)));
  }

  /** A held write whose turn had an action refused: don't run it, and tell the model why. */
  private async skipHeld(turn: PendingTurn, call: PendingCall) {
    const result = JSON.stringify({
      error:
        "Not done: held until the other actions in this step were decided, and one was rejected or expired. " +
        "Call it again only if it still makes sense without them.",
    });
    this.emit({ type: "tool_call", step: turn.step, tool: call.name, args: call.args, write: true, approval: "skipped" });
    await this.complete(turn, call, "skipped", result, this.run.suspectedInjection);
  }

  /** An awaiting call whose approval was decided: run it if approved, otherwise tell the model why not. */
  private async settleDecided(turn: PendingTurn, call: PendingCall, decided: Approval) {
    if (decided.status === "approved") {
      call.args = decided.args; // frozen at pause: exactly what the human saw
      return this.execute(turn, call, "approved");
    }
    const approval = decided.status === "expired" ? "expired" : "rejected";
    const result = JSON.stringify({
      error:
        approval === "expired"
          ? "Not done: the approval expired before anyone decided. Do not retry this action; say what you would have done."
          : `Rejected by approver: ${decided.reason ?? "(no reason given)"}. Do not retry this action.`,
    });
    this.emit({ type: "tool_call", step: turn.step, tool: call.name, args: call.args, write: true, approval, approver: decided.decidedBy ?? undefined });
    await this.complete(turn, call, approval, result, this.run.suspectedInjection);
  }

  private async execute(turn: PendingTurn, call: PendingCall, approval: "auto" | "policy" | "approved") {
    const { name, args } = call;
    const write = approval !== "auto";
    Object.assign(call, { write, approval });
    if (write) {
      call.state = "executing";
      await this.save({ pendingTurn: turn }); // mark it BEFORE the write, so a crash can't hide that it started
    }
    const t1 = Date.now();
    const out = await this.deps.tools.call(name, args, {
      signal: this.abort.signal,
      // The same for every attempt at this call, and different for every other call.
      idempotencyKey: write ? idempotencyKey(this.run.id, turn.step, call.index) : undefined,
    });
    this.checkLease();
    let suspectedInjection = this.run.suspectedInjection;
    if (out.text.includes("POSSIBLE PROMPT INJECTION") && !suspectedInjection) {
      suspectedInjection = true;
      this.emit({ type: "guardrail", step: turn.step, rule: "prompt_injection_flagged", detail: name });
    }
    const approver = approval === "approved" ? "human" : approval === "policy" ? "policy" : undefined;
    this.emit({ type: "tool_call", step: turn.step, tool: name, args, write, approval, approver, ok: !out.isError, ms: Date.now() - t1 });
    await this.complete(turn, call, approval, out.text, suspectedInjection);
  }

  /** Mark the call done and save its result. */
  private async complete(turn: PendingTurn, call: PendingCall, approval: ToolCallRecord["approval"], result: string, suspectedInjection: boolean) {
    Object.assign(call, { state: "done", approval, result });
    const record: ToolCallRecord = { tool: call.name, args: call.args, write: call.write ?? false, approval, result };
    await this.save({ pendingTurn: turn, toolCalls: [...this.run.toolCalls, record], suspectedInjection });
    this.deps.onEvent?.({ kind: "tool", text: `${call.name}(${JSON.stringify(call.args)}) ${approval !== "auto" ? `[${approval}]` : ""}` });
  }
}

/** runId:step:callIndex. A retry of the same call gets the same key; no other call can. */
export const idempotencyKey = (runId: string, step: number, callIndex: number) => `${runId}:${step}:${callIndex}`;

const toRunEvent = ({ type, ...data }: AuditEvent) => ({ type, data });

/** How much of the model's text a model_call event keeps: enough for the live view, small enough for every row. */
export const MODEL_TEXT_LIMIT = 2000;
const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
