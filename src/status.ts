/** Stage V3 · single-writer Working status. UI/host effects are supplied as an instance sink. */
import { formatDurShort } from "./format.js";
import type { Phase, RequestOutcome } from "./agy-adapter.js";

export type StatusOwner = "pi" | "agy";
export type StatusState = { phase?: Phase; outcome?: RequestOutcome; startedAt?: number; now?: number; waiting?: boolean };
export interface StatusSink { write(text: string): void; clear(): void }

/** Maps protocol facts to the one permitted Working line; phaseDetail is intentionally never parsed. */
export function statusText(state: StatusState): string | undefined {
  let label: string;
  if (state.waiting && state.phase !== "waiting_permission" && state.phase !== "waiting_answer") label = "Waiting";
  else if (state.outcome === "completed") label = "Completed";
  else if (state.outcome === "failed") label = "Failed";
  else if (state.outcome === "cancelled") label = "Cancelled";
  else if (state.outcome === "interrupted") label = "Interrupted";
  else {
    switch (state.phase) {
      case "waiting_permission": label = "Waiting for permission"; break;
      case "waiting_answer": label = "Waiting for answer"; break;
      case "idle": return undefined;
      default: label = "Working";
    }
  }
  const now = state.now ?? Date.now();
  if (state.startedAt === undefined || !Number.isFinite(state.startedAt) || now < state.startedAt) return label;
  const elapsed = formatDurShort(now - state.startedAt);
  return elapsed ? `${label} · ${elapsed}` : label;
}

/**
 * Ownership is explicit: Pi can be written during ordinary Pi work; active AGY needs claim() AND request facts.
 * Releasing AGY does not clear/write status—the producer has already resumed its own writer synchronously.
 */
export class StatusController {
  private owner?: StatusOwner;
  private lastText?: string;
  private timer?: ReturnType<typeof setTimeout>;
  private pending?: { state: StatusState; sink: StatusSink };
  private disposed = false;
  constructor(private readonly now: () => number = Date.now, private readonly throttleMs = 500) {}

  acquire(owner: StatusOwner): void {
    if (this.disposed) return;
    // Actual AGY activity retains priority. An explicitly idle display holder is not an active request.
    if (this.owner === "agy" && owner === "pi" && !(this.pending?.state.phase === "idle" && this.pending.state.outcome !== "running")) return;
    if (this.owner && this.owner !== owner) this.release(this.owner);
    this.owner = owner;
  }
  release(owner: StatusOwner): void {
    if (this.owner !== owner) return;
    this.owner = undefined;
    this.pending = undefined;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.lastText = undefined;
    // In particular, do not call the old sink when AGY ownership is released.
  }

  update(owner: StatusOwner, state: StatusState, sink: StatusSink, immediate = false): boolean {
    if (this.disposed || this.owner !== owner) return false;
    this.pending = { state, sink };
    if (immediate) { this.flush(); return true; }
    if (!this.timer) this.timer = setTimeout(() => this.flush(), this.throttleMs);
    return true;
  }

  private flush(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    const pending = this.pending;
    if (!pending || !this.owner || this.disposed) return;
    const state = { ...pending.state, now: pending.state.now ?? this.now() };
    const text = statusText(state);
    if (text !== this.lastText) {
      this.lastText = text;
      try { if (text === undefined) pending.sink.clear(); else pending.sink.write(text); } catch {}
    }
    if (this.owner === "agy" && pending.state.outcome === "running") {
      this.timer = setTimeout(() => this.flush(), this.throttleMs);
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.pending = undefined;
    this.owner = undefined;
  }
}