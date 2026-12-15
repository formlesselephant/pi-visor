import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { formatTokensShort } from "./format.js";
import { timingParts, type RunTheme } from "./run-style.js";
import type { RunTasks } from "./run-model.js";

/** Per-run token totals. Cache read and write keep separate meanings; the cache segment shows both when room allows. */
export interface RunTokens { input: number; cache: number; output: number; cacheWrite?: number }

/**
 * Gate 1 (A): header row 1 is `▸|▾ ● Run N · <status>`; row 2 is the metadata line.
 * `label` is the already-derived status word from run-model (never inferred from tool errors).
 */
export interface RunStatus {
  index: number;
  /** Working, Waiting for permission, Waiting for answer, Completed, Failed, Cancelled, Interrupted. */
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

/** Row 1 depends on the arrow alone; the rows after it are the same wherever the block is drawn. */
export interface StatusErrorRange { row: number; startX: number; endX: number }
export interface StatusParts { first(arrow: string): string[]; rest: string[]; errorRanges: StatusErrorRange[] }

/**
 * Metadata segments in Gate 1 display order: time · tools · errors · tasks · in · cache · out.
 * `drop` ranks removal under narrow widths (lowest goes first): cache(1) → in(2) → out(3) → tasks(4) → time(5).
 * Status, tools and errors are never dropped.
 */
function metaSegments(t: RunTheme, status: RunStatus): Array<{ text: string; isError?: boolean; rawWidth?: number; drop: number }> {
  const segs: Array<{ text: string; isError?: boolean; rawWidth?: number; drop: number }> = [];
  const duration = timingParts({ durationMs: status.durationMs }, true)[0];
  if (duration) segs.push({ text: t.fg("muted", duration), drop: 5 });
  segs.push({ text: t.fg("muted", plural(status.tools, "tool", "tools")), drop: 9 });
  if (status.errors) {
    const label = plural(status.errors, "error", "errors");
    segs.push({ text: t.fg("error", label), isError: true, rawWidth: visibleWidth(label), drop: 9 });
  }
  if (status.tasks) segs.push({ text: t.fg("muted", `tasks ${status.tasks.done}/${status.tasks.total}`), drop: 4 });
  const tk = status.tokens;
  if (tk) {
    segs.push({ text: t.fg("muted", `in ${formatTokensShort(tk.input)}`), drop: 2 });
    if (tk.cache > 0 || (tk.cacheWrite ?? 0) > 0) {
      const cache = tk.cacheWrite !== undefined
        ? `cache r${formatTokensShort(tk.cache)} w${formatTokensShort(tk.cacheWrite)}`
        : `cache ${formatTokensShort(tk.cache)}`;
      segs.push({ text: t.fg("muted", cache), drop: 1 });
    }
    segs.push({ text: t.fg("muted", `out ${formatTokensShort(tk.output)}`), drop: 3 });
  }
  return segs;
}

/** The unframed block, with row 1 left open on its arrow so header and footer share the rest. */
export function statusParts(t: RunTheme, status: RunStatus, width: number, restWidth = width): StatusParts {
  const w = Math.max(1, width);
  const rw = Math.max(1, restWidth);
  const title = t.fg("text", t.bold(`Run ${status.index}${status.label ? ` · ${status.label}` : ""}`));
  const dot = status.label === "Failed" ? t.fg("dim", "✗") : t.fg(status.dot, "●");
  // Wall-clock presentation belongs to the user message; this header only shows Run facts.
  const first = (arrow: string): string[] => [truncateToWidth(t.fg("accent", arrow) + " " + dot + " " + title, w, "…")];

  // Row 2: whole segments only. A segment is never split or clipped; the lowest priority goes first.
  const separator = t.fg("muted", " · ");
  const sepWidth = 3;
  const room = Math.max(1, rw - 2);
  const all = metaSegments(t, status);
  const fits = (list: typeof all) => {
    let width = 0;
    list.forEach((seg, i) => { width += visibleWidth(seg.text) + (i ? sepWidth : 0); });
    return width <= room;
  };
  let kept = all.slice();
  // Gate 1 drop order: cache first, then in, out, tasks, time. The smallest `drop` value goes first.
  // Tools and errors (drop 9) are never removed.
  while (!fits(kept)) {
    let victim = -1;
    kept.forEach((seg, i) => { if (seg.drop < 9 && (victim < 0 || seg.drop < kept[victim].drop)) victim = i; });
    if (victim < 0) break;
    kept.splice(victim, 1);
  }
  const row = kept.map((s) => s.text).join(separator);
  const rest: string[] = [];
  const errorRanges: StatusErrorRange[] = [];
  const errorSeg = kept.find((s) => s.isError);
  if (errorSeg) {
    let start = 0;
    for (const seg of kept) { if (seg === errorSeg) break; start += visibleWidth(seg.text) + sepWidth; }
    // Coordinates are relative to the unindented row; the caller adds the shared indent once.
    errorRanges.push({ row: 0, startX: start, endX: start + (errorSeg.rawWidth ?? 0) });
  }
  // Indentation is owned by the caller's row helper, so the block is measured at its inner width here.
  for (const line of wrapTextWithAnsi(row, room)) rest.push(line);
  return { first, rest, errorRanges };
}

/**
 * The two-row status block shared by the header, the footer and the collapsed box.
 * Gate 1 (A): no tree rules. Expanded and collapsed headers differ only by the arrow.
 */
export function statusBlock(t: RunTheme, status: RunStatus, arrow: string, width: number): string[] {
  const parts = statusParts(t, status, width);
  return [...parts.first(arrow), ...parts.rest];
}
