/**
 * Stage V2 · pure execution facts for Visor Runs. No Pi components, no expansion state.
 * Expansion choices live in run-view, so a fact update can never reset a user's click.
 */

/** Per-run token totals. Cache read and write keep separate meanings (architecture §7). */
export interface RunUsage {
  input?: number;
  cacheRead?: number;
  cacheWrite?: number;
  output?: number;
}

export type RunPhase = "working" | "waiting_permission" | "waiting_answer" | "done";
export type RunOutcome = "completed" | "failed" | "cancelled" | "interrupted" | "unknown";

export interface TaskProgress { done: number; total: number }
export type RunTasks = TaskProgress;

export interface RunMember {
  /** Stable identity: session + request/frame + toolCallId, or the native component id. */
  id: string;
  kind: "tool" | "note";
  /** Monotonic first-seen order inside this Run; never reshuffled by later updates. */
  order: number;
  toolName?: string;
  settled: boolean;
  failed: boolean;
  stopped: boolean;
}

export class RunModel {
  readonly members: RunMember[] = [];
  private readonly byId = new Map<string, RunMember>();
  private nextOrder = 0;
  usage: RunUsage = {};
  /** Per assistant message identity, so a re-delivered message is counted once. */
  private counted = new Set<string>();
  tasks?: TaskProgress;
  phase: RunPhase = "working";
  outcome?: RunOutcome;
  /** First timestamp observed on a Run member. */
  startedAt?: number;
  /** User/request boundary timestamp, when known. */
  requestStartedAt?: number;
  /** Wall-clock end (last settled assistant/tool time), if known. */
  endedAt?: number;
  /** Activity duration used for row 2 when the clock is not running (ms). */
  durationMs?: number;

  constructor(public index: number, readonly boundaryId?: string) {}

  /** Live while the request has not reached a terminal phase. The only source for the live flag. */
  get live(): boolean { return this.phase !== "done"; }

  /** Row-1 clock: prefer the request boundary, falling back to the first observed member timestamp. */
  get displayTime(): number | undefined { return this.requestStartedAt ?? this.startedAt; }

  /** Freeze the request as finished with a terminal outcome. */
  settle(outcome: RunOutcome, endedAt?: number): void {
    this.phase = "done";
    this.outcome = outcome;
    if (endedAt !== undefined) this.endedAt = endedAt;
  }

  /** Add or update a member. Position is fixed by first appearance. */
  upsert(id: string, patch: Partial<Omit<RunMember, "id" | "order">> & { kind: RunMember["kind"] }): RunMember {
    let member = this.byId.get(id);
    if (!member) {
      member = { settled: false, failed: false, stopped: false, ...patch, id, order: this.nextOrder++ };
      this.byId.set(id, member);
      this.members.push(member);
      return member;
    }
    Object.assign(member, patch);
    return member;
  }

  get(id: string): RunMember | undefined { return this.byId.get(id); }

  get tools(): RunMember[] { return this.members.filter((m) => m.kind === "tool"); }

  get counts(): { tools: number; running: number; errors: number; notes: number } {
    let running = 0; let errors = 0; let notes = 0;
    for (const m of this.members) {
      if (m.kind === "note") { notes++; continue; }
      if (!m.settled && !m.stopped) running++;
      if (m.failed && !m.stopped) errors++;
    }
    return { tools: this.tools.length, running, errors, notes };
  }

  /**
   * Count one assistant message's usage. Identity is the message object's id/timestamp pair, so the
   * same final message delivered live and again on rebuild adds exactly once. Unknown fields stay
   * absent rather than becoming 0.
   */
  addUsage(messageId: string, usage: { input?: number; cacheRead?: number; cacheWrite?: number; output?: number } | undefined): boolean {
    if (!usage || this.counted.has(messageId)) return false;
    this.counted.add(messageId);
    const add = (prev: number | undefined, next: number | undefined): number | undefined => {
      if (typeof next !== "number" || !Number.isFinite(next) || next < 0) return prev;
      return (prev ?? 0) + next;
    };
    this.usage = {
      input: add(this.usage.input, usage.input),
      cacheRead: add(this.usage.cacheRead, usage.cacheRead),
      cacheWrite: add(this.usage.cacheWrite, usage.cacheWrite),
      output: add(this.usage.output, usage.output),
    };
    return true;
  }

  /** Latest task board seen in this Run's own tool results. */
  setTasks(tasks: Array<{ status?: string }> | undefined): void {
    if (!tasks) return;
    const visible = tasks.filter((t) => t.status !== "deleted");
    if (!visible.length) { this.tasks = undefined; return; }
    const done = visible.filter((t) => t.status === "completed").length;
    this.tasks = { done, total: visible.length };
  }
}

/** Formatting-free derivation of the status words (architecture §2 / implementation-plan §3.1). */
export function statusWord(run: RunModel): string {
  if (run.phase === "waiting_permission") return "Waiting for permission";
  if (run.phase === "waiting_answer") return "Waiting for answer";
  if (run.phase === "working") return "Working";
  switch (run.outcome) {
    case "failed": return "Failed";
    case "cancelled": return "Cancelled";
    case "interrupted": return "Interrupted";
    case "unknown": return "";
    default: return "Completed";
  }
}
