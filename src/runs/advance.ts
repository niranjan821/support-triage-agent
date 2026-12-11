// advanceRun: the agent loop as a function that does as much as it can, saves
// after every step, and returns. Any runner can call it for any run: all the
// state it needs is in the database.
//
//   1. claim the lease (someone else has it: return null)
//   2. finish a turn that was in progress, skipping tool calls already done
//   3. loop: model call → checkpoint → each tool call → checkpoint → next step
//   4. finish: done | step_limit | token_limit | failed
//
// While it runs, a heartbeat renews the lease. If the lease is lost (another
// runner took over), the heartbeat cancels the step and nothing more is saved.
//
// Design: docs/design/pausable-runs.md
import type { Db } from "../db/client.js";
import { audit, type AuditEvent } from "../agent/audit.js";
import type { ModelClient, ToolSpec } from "../agent/model.js";
import type { ToolExecutor } from "../agent/tools.js";
import { DEFAULT_LIMITS, isWriteTool, needsApproval, type Limits } from "../policy.js";
import { claimLease, isFinal, LEASE_SECONDS, LeaseLostError, newLeaseOwner, pauseOrFinish, renewLease, saveCheckpoint } from "./store.js";
import type { Run, RunChanges } from "./types.js";

export type Approver = (call: { tool: string; args: Record<string, unknown>; warnings: string[] }) => Promise<boolean>;

export interface ToolCallRecord {
  tool: string;
  args: Record<string, unknown>;
  write: boolean;
  approval: "auto" | "policy" | "approved" | "rejected"; // auto = read, policy = low-risk write
  result: string;
}

/**
 * A model turn whose tool calls are being run. Saved in runs.pending_turn so a
 * crash mid-turn resumes with only the calls that aren't done yet.
 *   pending → executing (writes only, saved BEFORE the write runs) → done
 */
export interface PendingCall {
  index: number;
  id?: string;
  name: string;
  args: Record<string, unknown>;
  state: "pending" | "executing" | "done";
  write?: boolean;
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
  approve: Approver;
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
          if (!(await this.finishTurn())) return this.run; // the turn ended the run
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
      // the run stays at its last checkpoint and the lease runs out, so it can be retried.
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
    this.emit({ type: "model_call", step, model: turn.model, inputTokens: turn.usage.inputTokens, outputTokens: turn.usage.outputTokens, ms: Date.now() - t0 });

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

  /** Run every call in the saved turn that isn't done, then send all results to the model as one message. */
  private async finishTurn(): Promise<boolean> {
    const turn = structuredClone(this.run.pendingTurn) as PendingTurn;
    for (const call of turn.calls) {
      if (call.state === "done") continue;
      if (call.state === "executing" && call.write) {
        // Interrupted mid-write: the write may or may not have happened, and we can't tell.
        // Don't guess and don't retry. (Idempotency keys will make this safe to retry.)
        this.emit({ type: "guardrail", step: turn.step, rule: "write_interrupted", detail: call.name });
        await this.end("failed", "", {
          error: `Stopped safely: ${call.name} (step ${turn.step}) was interrupted and may or may not have run. It was not retried; check the case by hand.`,
        });
        return false;
      }
      await this.runCall(turn, call); // a read left 'executing' is simply run again: reads are harmless
    }
    const results = turn.calls.map((c) => ({ id: c.id, name: c.name, result: c.result ?? "" }));
    await this.save({ contents: [...this.run.contents, this.deps.model.toolResultsMessage(results)], pendingTurn: null });
    return true;
  }

  private async runCall(turn: PendingTurn, call: PendingCall) {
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
    let approval: ToolCallRecord["approval"] = "auto";
    if (needsApproval(tool, { args, suspectedInjection: this.run.suspectedInjection })) {
      const warnings = this.run.suspectedInjection ? ["This case contains a suspected prompt injection. Check this action is what the case really needs."] : [];
      approval = (await this.deps.approve({ tool: name, args, warnings })) ? "approved" : "rejected";
      this.checkLease();
    } else if (write) {
      approval = "policy"; // low-risk write, allowed by policy without a human
    }
    Object.assign(call, { write, approval });

    let result: string;
    let suspectedInjection = this.run.suspectedInjection;
    if (approval === "rejected") {
      result = JSON.stringify({ error: "Rejected by human reviewer. Do not retry this action." });
      this.emit({ type: "tool_call", step: turn.step, tool: name, args, write, approval, approver: "human" });
    } else {
      if (write) {
        call.state = "executing";
        await this.save({ pendingTurn: turn }); // mark it BEFORE the write, so a crash can't hide that it started
      }
      const t1 = Date.now();
      const out = await this.deps.tools.call(name, args, this.abort.signal);
      this.checkLease();
      result = out.text;
      if (result.includes("POSSIBLE PROMPT INJECTION") && !suspectedInjection) {
        suspectedInjection = true;
        this.emit({ type: "guardrail", step: turn.step, rule: "prompt_injection_flagged", detail: name });
      }
      const approver = approval === "approved" ? "human" : approval === "policy" ? "policy" : undefined;
      this.emit({ type: "tool_call", step: turn.step, tool: name, args, write, approval, approver, ok: !out.isError, ms: Date.now() - t1 });
    }

    Object.assign(call, { state: "done", result });
    const record: ToolCallRecord = { tool: name, args, write, approval, result };
    await this.save({ pendingTurn: turn, toolCalls: [...this.run.toolCalls, record], suspectedInjection });
    this.deps.onEvent?.({ kind: "tool", text: `${name}(${JSON.stringify(args)}) ${approval !== "auto" ? `[${approval}]` : ""}` });
  }
}

const toRunEvent = ({ type, ...data }: AuditEvent) => ({ type, data });
