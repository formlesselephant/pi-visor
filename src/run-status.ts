import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { timingParts, type RunTheme } from "./run-style.js";
import type { RunTasks } from "./run-model.js";

/** Per-run token totals. Kept for structural compatibility with RunGroup metadata. */
export interface RunTokens { input: number; cache: number; output: number; cacheWrite?: number }

/**
 * Compact one-row tool-group status:
 * `▸|▾ ● 3 tools · 1s` (`· 1 running`, `· 1 error`, `· tasks 3/8`, or terminal abnormal state).
 */
export interface RunStatus {
  index: number;
  label: string;
  dot: "text" | "dim";
  durationMs?: number;
  tools: number;
  running: number;
  notes: number;
  errors: number;
  tasks?: RunTasks;
  tokens?: RunTokens;
}

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

export interface StatusErrorRange { row: number; startX: number; endX: number }
export interface StatusParts { first(arrow: string): string[]; rest: string[]; errorRanges: StatusErrorRange[] }

const ABNORMAL_LABELS = new Set(["Failed", "Cancelled", "Interrupted", "Waiting for permission", "Waiting for answer"]);

function headerSegments(t: RunTheme, status: RunStatus): Array<{ text: string; isError?: boolean; rawWidth?: number; drop: number }> {
  const segs: Array<{ text: string; isError?: boolean; rawWidth?: number; drop: number }> = [];
  segs.push({ text: t.fg("text", t.bold(plural(status.tools, "tool", "tools"))), drop: 9 });
  if (status.running > 0) {
    segs.push({ text: t.fg("muted", `${status.running} running`), drop: 5 });
  }
  if (ABNORMAL_LABELS.has(status.label)) {
    const color = status.label === "Failed" ? "error" : status.label === "Cancelled" || status.label === "Interrupted" ? "warning" : "muted";
    segs.push({ text: t.fg(color, status.label), drop: 8 });
  }
  const duration = timingParts({ durationMs: status.durationMs }, true)[0];
  if (duration) segs.push({ text: t.fg("muted", duration), drop: 4 });
  if (status.errors) {
    const label = plural(status.errors, "error", "errors");
    segs.push({ text: t.fg("error", label), isError: true, rawWidth: visibleWidth(label), drop: 9 });
  }
  if (status.tasks) segs.push({ text: t.fg("muted", `tasks ${status.tasks.done}/${status.tasks.total}`), drop: 2 });
  return segs;
}

/** Single-line compact tool-group header with clickable error range on row 0. */
export function statusParts(t: RunTheme, status: RunStatus, width: number, _restWidth = width): StatusParts {
  const w = Math.max(1, width);
  const dot = status.label === "Failed" ? t.fg("dim", "✗") : t.fg(status.dot, "●");
  const prefixWidth = 4; // "▸ ● "
  const room = Math.max(1, w - prefixWidth);
  const separator = t.fg("muted", " · ");
  const sepWidth = 3;
  const all = headerSegments(t, status);
  const fits = (list: typeof all) => {
    let total = 0;
    list.forEach((seg, i) => { total += visibleWidth(seg.text) + (i ? sepWidth : 0); });
    return total <= room;
  };
  const kept = all.slice();
  while (!fits(kept)) {
    let victim = -1;
    kept.forEach((seg, i) => { if (seg.drop < 9 && (victim < 0 || seg.drop < kept[victim].drop)) victim = i; });
    if (victim < 0) break;
    kept.splice(victim, 1);
  }
  const errorRanges: StatusErrorRange[] = [];
  const errorSeg = kept.find((s) => s.isError);
  if (errorSeg) {
    let start = prefixWidth;
    for (const seg of kept) { if (seg === errorSeg) break; start += visibleWidth(seg.text) + sepWidth; }
    errorRanges.push({ row: 0, startX: start, endX: start + (errorSeg.rawWidth ?? 0) });
  }
  const body = kept.map((s) => s.text).join(separator);
  const first = (arrow: string): string[] => [truncateToWidth(t.fg("accent", arrow) + " " + dot + " " + body, w, "…")];
  return { first, rest: [], errorRanges };
}

export function statusBlock(t: RunTheme, status: RunStatus, arrow: string, width: number): string[] {
  return statusParts(t, status, width).first(arrow);
}
