/** P0: instance-local request clock. Rendering reads frozen facts; it never advances or settles this state. */
import type { Phase, RequestOutcome, RequestSnapshot } from "./agy-adapter.js";
import { formatDurShort } from "./format.js";

export type ResponseEvidence = "thinking-start" | "content-or-tool";

export interface ActivitySnapshot {
  id: number;
  source: "pi" | "agy";
  phase: Phase;
  submittedAt: number;
  respondedAt?: number;
  /** First actual content/tool observation; preserves the Run's existing clock floor. */
  contentRespondedAt?: number;
  endedAt?: number;
  outcome?: Exclude<RequestOutcome, "running">;
}
interface Activity extends ActivitySnapshot {
  agyRequestId?: string;
  agyOutcome?: RequestOutcome;
  /** Per-message stopReason is not the outer boundary decision, nor the AGY provider result. */
  piMessageOutcome?: Exclude<RequestOutcome, "running">;
  boundaryOutcome?: Exclude<RequestOutcome, "running">;
}

export function activitySummary(state: ActivitySnapshot): string {
  const label = { completed: "Completed", failed: "Failed", cancelled: "Cancelled", interrupted: "Interrupted", unknown: "Ended" }[state.outcome ?? "unknown"];
  return state.respondedAt === undefined || state.endedAt === undefined ? label
    : `${label} · ${formatDurShort(Math.max(0, state.endedAt - state.respondedAt))}`;
}

export class RequestLifecycle {
  private sequence = 0;
  private current?: Activity;
  /** Also remembers retired requests within the same outer loop, not merely retired user turns. */
  private agyRequests = new Map<string, number>();
  constructor(private readonly now: () => number = () => Date.now()) {}
  get snapshot(): Readonly<ActivitySnapshot> | undefined { return this.current && { ...this.current }; }
  get active(): boolean { return !!this.current && this.current.endedAt === undefined; }
  start(): void {
    this.current = { id: ++this.sequence, source: "pi", phase: "connecting", submittedAt: this.now() };
  }
  response(phase: Phase, evidence: ResponseEvidence = "content-or-tool"): void {
    if (!this.current || !this.active) return;
    const observedAt = this.now();
    this.current.respondedAt ??= observedAt;
    if (evidence === "content-or-tool") this.current.contentRespondedAt ??= observedAt;
    // A Pi text delta cannot hide an authoritative AGY permission/answer wait.
    if (this.current.source === "pi") this.current.phase = phase;
  }
  prompt(phase: Phase): void { if (this.current && this.active) this.current.phase = phase; }
  piEnd(stopReason: string | undefined): void {
    if (!this.current || !this.active) return;
    this.current.piMessageOutcome = stopReason === "stop" || stopReason === "length" ? "completed"
      : stopReason === "error" ? "failed" : stopReason === "aborted" ? "cancelled" : undefined;
    // A new assistant message also proves continuation when a later boundary handler chose it.
    if (stopReason === undefined) this.current.boundaryOutcome = undefined;
  }
  piBoundary(outcome: string, continued = false): void {
    const state = this.current;
    if (!state || !this.active) return;
    if (continued) {
      state.boundaryOutcome = undefined;
      state.piMessageOutcome = undefined;
      // Retire the completed attempt, so late enrichment cannot restore its obsolete failure candidate.
      // Keep the outer identity and first-response clock; the next provider gets a fresh candidate.
      if (state.agyOutcome !== "running") { state.agyOutcome = undefined; state.agyRequestId = undefined; }
      return;
    }
    state.boundaryOutcome = outcome === "completed" ? "completed" : outcome === "error" ? "failed"
      : outcome === "aborted" ? "cancelled" : undefined;
  }
  agy(request: RequestSnapshot, boundaryEntryId: string | undefined): boolean {
    const state = this.current;
    if (!state || !this.active) return false;
    const owner = this.agyRequests.get(request.requestId);
    if (owner !== undefined && (owner !== state.id || state.agyRequestId !== request.requestId)) return false;
    if (request.boundaryEntryId && boundaryEntryId && request.boundaryEntryId !== boundaryEntryId) return false;
    // History/old terminal snapshots never turn a new ordinary Pi submission into an AGY activity.
    if (owner === undefined && request.outcome !== "running") return false;
    if (state.agyRequestId !== request.requestId && state.agyOutcome === "running") return false;
    this.agyRequests.set(request.requestId, state.id);
    state.source = "agy";
    state.agyRequestId = request.requestId;
    state.agyOutcome = request.outcome;
    // Provider-idle/terminal does not remove the whole-loop Working display.
    if (request.outcome === "running" && request.phase !== "idle") state.phase = request.phase;
    return true;
  }
  settle(aborted: boolean): boolean {
    const state = this.current;
    if (!state || !this.active) return false;
    const boundaryFailure = state.boundaryOutcome === "failed" || state.boundaryOutcome === "cancelled" ? state.boundaryOutcome : undefined;
    if (state.source === "agy" && state.agyOutcome === "running" && !aborted && !boundaryFailure) return false;
    const agyFailure = state.source === "agy" && (state.agyOutcome === "failed" || state.agyOutcome === "cancelled" || state.agyOutcome === "interrupted") ? state.agyOutcome : undefined;
    // Native's precise negative outcome wins over generic Pi success/abort labels. An explicit outer failure
    // in turn wins over a successful provider attempt. Unknown never becomes success by default.
    const fallback = state.source === "agy" && state.agyOutcome !== undefined
      ? state.agyOutcome === "running" ? "unknown" : state.agyOutcome
      : state.boundaryOutcome ?? state.piMessageOutcome ?? "unknown";
    state.outcome = agyFailure ?? (aborted ? "cancelled" : boundaryFailure ?? fallback);
    state.endedAt = this.now();
    state.phase = "idle";
    return true;
  }
  reset(): void { this.current = undefined; this.agyRequests.clear(); }
}
