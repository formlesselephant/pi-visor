/**
 * Stage V2 · single-tool view (architecture v3 §2, Gate 1 decision for single tools).
 *
 * This module owns what a tool looks like inside a Run: the summary/footer line and the per-tool presentation
 * record. It has no dependency on Pi's native renderer machinery and does not patch any prototype, so the host
 * seam (tool-display.ts) can depend on it and not the other way round.
 *
 * Summary rules (Gate 1 A): no arrow prefix; `  <summary> · <time>`; a failed line starts with `✗`;
 * a user-stopped tool reads `Cancelled`; a tool reads `pending` before execution and `running · 12s` while executing.
 */
import { formatDurSettled, formatDurShort, compactResult, extractToolText } from "./format.js";
import { timingParts, type RecordedTiming } from "./run-style.js";

/** Per-tool presentation that a Run hands to its child view. Defined here so the view has no host dependency. */
export interface GroupToolPresentation {
  toolName?: string;
  timing?: RecordedTiming;
  stopped?: boolean;
  hasResult?: boolean;
  /** Transient observation shared with the live Pi call registry; never present for history or AGY. */
  piWait?: { since?: number };
  errorFocus?: boolean;
  errorTruncated?: boolean;
  callHeader?: (width: number) => string;
  callBody?: (width: number) => string[];
}

export type ThemeLike = { fg(c: string, s: string): string; bold(s: string): string };

/** How long the call took, preferring Pi's measured durationMs over render-time fallback. */
export function settledDuration(
  ctx: { state?: Record<string, unknown>; durationMs?: number } | undefined,
  startedAt: number | undefined,
): string {
  if (typeof ctx?.durationMs === "number" && Number.isFinite(ctx.durationMs) && ctx.durationMs >= 0) {
    return formatDurSettled(ctx.durationMs);
  }
  if (!startedAt) return "";
  const state = ctx?.state;
  if (state && typeof state.endedAt !== "number") state.endedAt = Date.now();
  const end = typeof state?.endedAt === "number" ? state.endedAt : Date.now();
  return formatDurSettled(Math.max(0, end - startedAt));
}

type GroupToolContext = { state?: Record<string, unknown>; durationMs?: number; executionStarted?: boolean; isPartial?: boolean; isError?: boolean };

/** One call phase feeds both the prefix and the status line. */
export function groupToolPhase(context: unknown, presentation?: GroupToolPresentation) {
  const ctx = context as GroupToolContext | undefined;
  if (presentation?.stopped) return "cancelled";
  const hasResult = presentation ? presentation.hasResult : !ctx?.isPartial;
  if (hasResult && !ctx?.isPartial) return ctx?.isError ? "failed" : "complete";
  return ctx?.executionStarted === true ? "running" : "pending";
}

/** Summary line while the tool has not produced a settled result. */
export function unsettledFooter(theme: unknown, context: unknown, presentation?: GroupToolPresentation): string {
  const t = theme as ThemeLike;
  const ctx = context as GroupToolContext | undefined;
  const phase = groupToolPhase(context, presentation);
  if (phase === "cancelled" && presentation?.piWait) return t.fg("warning", "  Cancelled");
  if (ctx?.executionStarted === false) {
    const since = phase === "pending" ? presentation?.piWait?.since : undefined;
    return t.fg("muted", since === undefined ? "  pending" : `  pending · ${formatDurShort(Date.now() - since)}`);
  }
  const startedAt = ctx?.state?.startedAt as number | undefined;
  const elapsed = startedAt ? formatDurShort(Date.now() - startedAt) : "";
  return t.fg("muted", elapsed && elapsed !== "0s" ? `  running · ${elapsed}` : "  running");
}

/** The one-line success summary: what the tool produced, in words a reader can scan. */
export function describeGroupOutcome(
  toolName: string | undefined,
  result: unknown,
  text: string,
): string {
  const lines = text ? text.split("\n") : [];
  const count = lines.filter((line) => line.trim()).length || lines.length;
  if (!text.trim()) return "Done";
  const compact = compactResult(result, text);
  if (compact) return compact;
  switch (toolName) {
    case "read":
      return `Read ${count} ${count === 1 ? "line" : "lines"}`;
    case "write":
      return "Wrote file";
    case "edit":
      return "Applied edit";
    case "grep":
    case "find":
    case "glob":
      return `Found ${count} ${count === 1 ? "match" : "matches"}`;
    default:
      return `${count} ${count === 1 ? "line" : "lines"}`;
  }
}

/** The settled summary line for one tool inside a Run. */
export function groupFooter(
  result: unknown,
  context: unknown,
  theme: unknown,
  presentation: GroupToolPresentation,
  tailNote?: string,
): string {
  const t = theme as ThemeLike;
  const ctx = context as GroupToolContext | undefined;
  if (!presentation.hasResult || ctx?.isPartial) return unsettledFooter(theme, context, presentation);
  const phase = groupToolPhase(context, presentation);

  const startedAt = ctx?.state?.startedAt as number | undefined;
  const dur = presentation.timing
    ? timingParts({ durationMs: presentation.timing.durationMs }, true)[0]
    : settledDuration(ctx, startedAt);
  const durPart = dur ? ` · ${dur}` : "";

  if (phase === "cancelled") {
    // Gate 1: a user-stopped tool reads "Cancelled" (request-level word), not "Stopped".
    return t.fg("warning", "  Cancelled") + t.fg("muted", durPart);
  }

  const text = extractToolText(result);
  const r = result as { details?: { exitCode?: number; exit_code?: number } };
  const exit = r.details?.exitCode ?? r.details?.exit_code ?? text.match(/(?:Exit code:|Command exited with code)\s*(-?\d+)/i)?.[1];
  if (phase === "failed") {
    const exitPart = exit !== undefined ? ` · exit ${exit}` : "";
    const notePart = tailNote ? ` · ${tailNote}` : "";
    // Gate 1: a failed line carries a ✗ marker in the error colour, then the exit code, then time.
    return t.fg("error", `  ✗ ${exitPart ? exitPart.slice(3) : "error"}`) + t.fg("muted", `${notePart}${durPart}`);
  }

  const summary = describeGroupOutcome(presentation.toolName, result, text);
  return t.fg("muted", `  ${summary}${durPart}`);
}
