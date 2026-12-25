import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, truncateToWidth, visibleWidth, wrapTextWithAnsi, type Component, type TUI, type TuiMouseEvent } from "@earendil-works/pi-tui";
import type { RunTheme } from "./run-style.js";

export const PLAN_WIDGET_KEY = "pi-visor:plan";
export const PLAN_EVENT_CHANNEL = "pi-visor:plan:v1";
export const PLAN_TOOL_NAME = "visor_plan";

export const PLAN_STEP_STATUSES = ["pending", "in_progress", "completed", "failed", "skipped"] as const;
export type PlanStepStatus = (typeof PLAN_STEP_STATUSES)[number];

export interface PlanStep {
  id?: string;
  title: string;
  status: PlanStepStatus;
}

export interface PlanStepUpdate {
  step?: number;
  id?: string;
  status?: PlanStepStatus;
  title?: string;
}

export interface PlanPayload {
  title?: string;
  steps?: PlanStep[];
  updates?: PlanStepUpdate[];
}

export type PlanOutcome = "active" | "completed" | "cancelled";

export interface PlanState {
  title: string;
  steps: PlanStep[];
  outcome: PlanOutcome;
  expanded: boolean;
  manualOverride: boolean;
  scrollOffset: number;
  manualScroll: boolean;
}

export interface PlanStats {
  completed: number;
  failed: number;
  inProgress: number;
  skipped: number;
  total: number;
}

export type PlanApplyResult =
  | { ok: true; cleared: boolean; summary: string }
  | { ok: false; error: string };

const STATUS_SET = new Set<string>(PLAN_STEP_STATUSES);
const MAX_TITLE_CHARS = 160;
const MAX_STEP_CHARS = 320;
const MAX_STEPS = 100;
const MAX_VISIBLE_STEPS = 8;
const PAGE_SCROLL_STEPS = 4;
const INDENT = 0;
const RIGHT_PAD = 2;

const PROGRESS_TOOL_NAMES = new Set<string>([
  "edit",
  "edit_file",
  "replace_file_content",
  "multi_replace_file_content",
  "write",
  "write_file",
  "write_to_file",
  "bash",
  "run_command",
  "execute_command",
  "powershell",
  "interactive_bash",
]);
const PROGRESS_MIN_TURNS = 5;
const PROGRESS_MIN_TOOLS = 7;
const READONLY_MIN_TURNS = 7;
const READONLY_MIN_TOOLS = 10;
const NUDGE_BACKOFF_TURNS = 2;
const MAX_NUDGES_PER_RUN = 2;

const PLAN_TOOL_PARAMETERS = {
  type: "object",
  additionalProperties: false,
  properties: {
    title: {
      type: "string",
      description:
        'Optional short subtitle shown after "Plan · ". Defaults to just "Plan" (or keeps the existing subtitle on incremental updates); leading "Plan" prefixes and separators are stripped automatically. May also be passed alone to rename the active plan subtitle.',
    },
    steps: {
      type: "array",
      description:
        "Complete ordered list of steps creating or replacing the current plan. Pass [] only when the user explicitly asks to clear and hide the panel. Mutually exclusive with 'updates'.",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["title", "status"],
        properties: {
          id: {
            type: "string",
            description: "Optional unique stable identifier for the step.",
          },
          title: {
            type: "string",
            minLength: 1,
            description: "Non-empty step label shown in the panel.",
          },
          status: {
            type: "string",
            enum: [...PLAN_STEP_STATUSES],
            description:
              "Current step state. Steps marked 'skipped' are excluded from the progress denominator.",
          },
        },
      },
    },
    updates: {
      type: "array",
      minItems: 1,
      description:
        "Lightweight incremental updates to existing plan steps by 1-based 'step' index or 'id'. Each update must include at least 'status' or 'title'. Mutually exclusive with 'steps'.",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          step: {
            type: "integer",
            minimum: 1,
            description: "1-based step number in the current plan.",
          },
          id: {
            type: "string",
            minLength: 1,
            description: "Step id from the current plan (alternative to 'step').",
          },
          status: {
            type: "string",
            enum: [...PLAN_STEP_STATUSES],
            description: "Optional new step status.",
          },
          title: {
            type: "string",
            minLength: 1,
            description: "Optional updated step title.",
          },
        },
      },
    },
  },
} as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function collapseLine(raw: string, maxChars: number): string {
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxChars) return collapsed;
  return collapsed.slice(0, maxChars).trimEnd();
}

const LEADING_SEP_RE = /^[\s:：·•・\-–—|｜/／,，、;；]+/;
const PLAN_PREFIX_RE = /^plan(?:\s*[:：·•・\-–—|｜/／,，、;；]\s*|\s+|(?=[\p{Script=Han}]))/iu;

function normalizePlanTitle(raw: string): string {
  let s = raw.replace(/\s+/g, " ").trim().replace(LEADING_SEP_RE, "");
  if (!s || /^plan$/i.test(s)) return "Plan";
  while (PLAN_PREFIX_RE.test(s)) {
    s = s.replace(PLAN_PREFIX_RE, "").replace(LEADING_SEP_RE, "").trim();
  }
  if (!s || /^plan$/i.test(s)) return "Plan";
  return s.length <= MAX_TITLE_CHARS ? s : s.slice(0, MAX_TITLE_CHARS).trimEnd();
}

export function normalizePlanPayload(raw: unknown):
  | { ok: true; value: { title: string; steps: PlanStep[] } | null }
  | { ok: false; error: string } {
  if (raw === null) return { ok: true, value: null };
  if (!isPlainObject(raw)) {
    return { ok: false, error: "Plan payload must be an object or null." };
  }

  let title = "Plan";
  if (raw.title !== undefined) {
    if (typeof raw.title !== "string") {
      return { ok: false, error: "Plan title must be a string." };
    }
    title = normalizePlanTitle(raw.title);
  }

  if (!Array.isArray(raw.steps)) {
    return { ok: false, error: "Plan steps must be an array." };
  }
  if (raw.steps.length === 0) {
    return { ok: true, value: null };
  }
  if (raw.steps.length > MAX_STEPS) {
    return { ok: false, error: `Plan cannot contain more than ${MAX_STEPS} steps.` };
  }

  const steps: PlanStep[] = [];
  const seenIds = new Set<string>();
  for (let i = 0; i < raw.steps.length; i++) {
    const entry = raw.steps[i];
    if (!isPlainObject(entry)) {
      return { ok: false, error: `Plan step ${i + 1} must be an object.` };
    }
    if (typeof entry.title !== "string") {
      return { ok: false, error: `Plan step ${i + 1} title must be a string.` };
    }
    const stepTitle = collapseLine(entry.title, MAX_STEP_CHARS);
    if (!stepTitle) {
      return { ok: false, error: `Plan step ${i + 1} title must not be empty.` };
    }
    if (typeof entry.status !== "string" || !STATUS_SET.has(entry.status)) {
      return {
        ok: false,
        error: `Plan step ${i + 1} has invalid status "${String(entry.status)}". Expected one of: ${PLAN_STEP_STATUSES.join(", ")}.`,
      };
    }
    const step: PlanStep = { title: stepTitle, status: entry.status as PlanStepStatus };
    if (entry.id !== undefined) {
      if (typeof entry.id !== "string") {
        return { ok: false, error: `Plan step ${i + 1} id must be a string.` };
      }
      const id = entry.id.trim();
      if (id) {
        if (seenIds.has(id)) {
          return { ok: false, error: `Plan step ${i + 1} has duplicate id "${id}".` };
        }
        seenIds.add(id);
        step.id = id;
      }
    }
    steps.push(step);
  }

  return { ok: true, value: { title, steps } };
}

export function planStats(steps: readonly PlanStep[]): PlanStats {
  let completed = 0;
  let failed = 0;
  let inProgress = 0;
  let skipped = 0;
  for (const step of steps) {
    if (step.status === "completed") completed++;
    else if (step.status === "failed") failed++;
    else if (step.status === "in_progress") inProgress++;
    else if (step.status === "skipped") skipped++;
  }
  return {
    completed,
    failed,
    inProgress,
    skipped,
    total: steps.length - skipped,
  };
}

function shortStepLabel(title: string, max = 40): string {
  if (title.length <= max) return title;
  return `${title.slice(0, max - 1).trimEnd()}…`;
}

function buildProgressAnchor(steps: readonly PlanStep[]): string {
  const activeIdx = steps.findIndex((s) => s.status === "in_progress");
  const nextIdx = steps.findIndex((s) => s.status === "pending");
  const anchors: string[] = [];
  if (activeIdx >= 0) anchors.push(`active #${activeIdx + 1} "${shortStepLabel(steps[activeIdx].title)}"`);
  if (nextIdx >= 0) anchors.push(`next #${nextIdx + 1} "${shortStepLabel(steps[nextIdx].title)}"`);
  return anchors.join(" · ");
}

function formatValidStepList(steps: readonly PlanStep[]): string {
  return steps
    .map((s, idx) => `#${idx + 1}${s.id ? `(${s.id})` : ""} "${shortStepLabel(s.title, 28)}"`)
    .join(", ");
}

function summarizePlan(title: string, steps: readonly PlanStep[]): string {
  const stats = planStats(steps);
  const parts = [`${stats.completed}/${stats.total} completed`];
  if (stats.failed > 0) parts.push(`${stats.failed} failed`);
  const heading = title === "Plan" ? "Plan" : `Plan · ${title}`;
  const anchor = buildProgressAnchor(steps);
  return anchor ? `${heading} updated: ${parts.join(", ")} · ${anchor}` : `${heading} updated: ${parts.join(", ")}`;
}

function computeAutoScrollOffset(steps: readonly PlanStep[]): number {
  const maxOffset = Math.max(0, steps.length - MAX_VISIBLE_STEPS);
  if (maxOffset === 0) return 0;
  let anchor = steps.findIndex((s) => s.status === "in_progress");
  if (anchor < 0) anchor = steps.findIndex((s) => s.status === "pending");
  if (anchor < 0) anchor = steps.findIndex((s) => s.status === "failed");
  if (anchor < 0) anchor = steps.length - 1;
  return Math.max(0, Math.min(maxOffset, anchor - 2));
}

function resolveScrollState(
  steps: readonly PlanStep[],
  prevOffset: number,
  manualScroll: boolean,
): { scrollOffset: number; manualScroll: boolean } {
  const maxOffset = Math.max(0, steps.length - MAX_VISIBLE_STEPS);
  if (maxOffset === 0) return { scrollOffset: 0, manualScroll: false };
  if (!manualScroll) {
    return { scrollOffset: computeAutoScrollOffset(steps), manualScroll: false };
  }
  const clamped = Math.max(0, Math.min(maxOffset, prevOffset));
  return { scrollOffset: clamped, manualScroll: true };
}

/** Pure state store for the live bottom-pinned plan panel. */
export class PlanStore {
  private current: PlanState | null = null;

  get state(): PlanState | null {
    return this.current;
  }

  apply(raw: unknown): PlanApplyResult {
    if (raw === null) {
      this.current = null;
      return { ok: true, cleared: true, summary: "Plan cleared" };
    }
    if (!isPlainObject(raw)) {
      return { ok: false, error: "Plan payload must be an object or null." };
    }
    const hasSteps = raw.steps !== undefined;
    const hasUpdates = raw.updates !== undefined;
    const hasTitle = raw.title !== undefined;
    if (hasSteps && hasUpdates) {
      return { ok: false, error: "Pass either 'steps' (full plan) or 'updates' (incremental updates), not both." };
    }
    if (!hasSteps && !hasUpdates) {
      if (hasTitle) {
        return this.applyTitleOnly(raw.title);
      }
      return { ok: false, error: "Plan payload must include 'steps', 'updates', or 'title'." };
    }
    if (hasUpdates) {
      return this.applyUpdates(raw);
    }

    const normalized = normalizePlanPayload(raw);
    if (!normalized.ok) return normalized;
    if (normalized.value === null) {
      this.current = null;
      return { ok: true, cleared: true, summary: "Plan cleared" };
    }
    const { title, steps } = normalized.value;
    const prev = this.current;
    const shouldReopen = !prev || prev.outcome !== "active";
    const scroll = resolveScrollState(steps, 0, false);
    this.current = {
      title,
      steps,
      outcome: "active",
      expanded: shouldReopen ? true : (prev.manualOverride ? prev.expanded : true),
      manualOverride: shouldReopen ? false : prev.manualOverride,
      scrollOffset: scroll.scrollOffset,
      manualScroll: scroll.manualScroll,
    };
    return { ok: true, cleared: false, summary: summarizePlan(title, steps) };
  }

  private applyTitleOnly(rawTitle: unknown): PlanApplyResult {
    const prev = this.current;
    if (!prev || prev.steps.length === 0) {
      return { ok: false, error: "No existing plan to update. Pass 'steps' to create a plan first." };
    }
    if (typeof rawTitle !== "string") {
      return { ok: false, error: "Plan title must be a string." };
    }
    const nextTitle = normalizePlanTitle(rawTitle);
    this.current = {
      ...prev,
      title: nextTitle,
    };
    return { ok: true, cleared: false, summary: summarizePlan(nextTitle, prev.steps) };
  }

  private applyUpdates(raw: Record<string, unknown>): PlanApplyResult {
    const prev = this.current;
    if (!prev || prev.steps.length === 0) {
      return { ok: false, error: "No existing plan to update. Pass 'steps' to create a plan first." };
    }
    let nextTitle = prev.title;
    if (raw.title !== undefined) {
      if (typeof raw.title !== "string") {
        return { ok: false, error: "Plan title must be a string." };
      }
      nextTitle = normalizePlanTitle(raw.title);
    }
    if (!Array.isArray(raw.updates) || raw.updates.length === 0) {
      return { ok: false, error: "Plan updates must be a non-empty array." };
    }

    const nextSteps: PlanStep[] = prev.steps.map((s) => ({ ...s }));
    for (let i = 0; i < raw.updates.length; i++) {
      const entry = raw.updates[i];
      if (!isPlainObject(entry)) {
        return { ok: false, error: `Plan update ${i + 1} must be an object.` };
      }
      const hasStatus = entry.status !== undefined;
      const hasEntryTitle = entry.title !== undefined;
      if (!hasStatus && !hasEntryTitle) {
        return { ok: false, error: `Plan update ${i + 1} must specify at least 'status' or 'title'.` };
      }
      if (hasStatus && (typeof entry.status !== "string" || !STATUS_SET.has(entry.status))) {
        return {
          ok: false,
          error: `Plan update ${i + 1} has invalid status "${String(entry.status)}". Expected one of: ${PLAN_STEP_STATUSES.join(", ")}.`,
        };
      }
      const hasStep = entry.step !== undefined;
      const hasId = entry.id !== undefined;
      if (!hasStep && !hasId) {
        return { ok: false, error: `Plan update ${i + 1} must specify 'step' (1..${nextSteps.length}) or 'id'.` };
      }

      let targetIdx = -1;
      if (hasStep) {
        if (typeof entry.step !== "number" || !Number.isInteger(entry.step) || entry.step < 1 || entry.step > nextSteps.length) {
          return {
            ok: false,
            error: `Plan update ${i + 1} has out-of-range step ${String(entry.step)}. Valid steps: ${formatValidStepList(nextSteps)}.`,
          };
        }
        targetIdx = entry.step - 1;
      }
      if (hasId) {
        if (typeof entry.id !== "string" || !entry.id.trim()) {
          return { ok: false, error: `Plan update ${i + 1} id must be a non-empty string.` };
        }
        const id = entry.id.trim();
        const idIdx = nextSteps.findIndex((s) => s.id === id);
        if (idIdx < 0) {
          return {
            ok: false,
            error: `Plan update ${i + 1} id "${id}" not found. Valid steps: ${formatValidStepList(nextSteps)}.`,
          };
        }
        if (targetIdx >= 0 && targetIdx !== idIdx) {
          return { ok: false, error: `Plan update ${i + 1} step ${entry.step} does not match id "${id}".` };
        }
        targetIdx = idIdx;
      }

      let updatedTitle = nextSteps[targetIdx].title;
      if (hasEntryTitle) {
        if (typeof entry.title !== "string") {
          return { ok: false, error: `Plan update ${i + 1} title must be a string.` };
        }
        updatedTitle = collapseLine(entry.title, MAX_STEP_CHARS);
        if (!updatedTitle) {
          return { ok: false, error: `Plan update ${i + 1} title must not be empty.` };
        }
      }

      nextSteps[targetIdx] = {
        ...nextSteps[targetIdx],
        title: updatedTitle,
        status: hasStatus ? (entry.status as PlanStepStatus) : nextSteps[targetIdx].status,
      };
    }

    const shouldReopen = prev.outcome !== "active";
    const scroll = resolveScrollState(nextSteps, prev.scrollOffset, shouldReopen ? false : prev.manualScroll);
    this.current = {
      title: nextTitle,
      steps: nextSteps,
      outcome: "active",
      expanded: shouldReopen ? true : (prev.manualOverride ? prev.expanded : true),
      manualOverride: shouldReopen ? false : prev.manualOverride,
      scrollOffset: scroll.scrollOffset,
      manualScroll: scroll.manualScroll,
    };
    return { ok: true, cleared: false, summary: summarizePlan(nextTitle, nextSteps) };
  }

  settle(aborted: boolean): boolean {
    if (!this.current) return false;
    const stats = planStats(this.current.steps);
    this.current.outcome = aborted ? "cancelled" : "completed";
    const isPaused = !aborted && stats.failed === 0 && stats.completed < stats.total;
    if (stats.failed > 0) {
      this.current.expanded = true;
    } else if (isPaused) {
      if (!this.current.manualOverride) this.current.expanded = true;
    } else if (!this.current.manualOverride) {
      this.current.expanded = false;
    }
    return true;
  }

  onUserMessage(): boolean {
    // Keep settled plans visible (auto-collapsed) across turns; only explicit clear (`[]` / `null`)
    // or session boundaries remove the panel.
    return false;
  }

  toggle(): boolean {
    if (!this.current) return false;
    this.current.expanded = !this.current.expanded;
    this.current.manualOverride = true;
    if (this.current.expanded) {
      const scroll = resolveScrollState(this.current.steps, 0, false);
      this.current.scrollOffset = scroll.scrollOffset;
      this.current.manualScroll = scroll.manualScroll;
    }
    return true;
  }

  scrollBy(delta: number): boolean {
    if (!this.current || !this.current.expanded) return false;
    const maxOffset = Math.max(0, this.current.steps.length - MAX_VISIBLE_STEPS);
    if (maxOffset === 0 || delta === 0) return false;
    const nextOffset = Math.max(0, Math.min(maxOffset, this.current.scrollOffset + delta));
    if (nextOffset === this.current.scrollOffset) return false;
    this.current.scrollOffset = nextOffset;
    this.current.manualScroll = nextOffset !== computeAutoScrollOffset(this.current.steps);
    return true;
  }

  collapse(): boolean {
    if (!this.current || !this.current.expanded) return false;
    this.current.expanded = false;
    this.current.manualOverride = false;
    return true;
  }

  clear(): boolean {
    if (!this.current) return false;
    this.current = null;
    return true;
  }
}

function padRightNoTruncate(line: string, width: number): string {
  const vw = visibleWidth(line);
  if (vw > width) return truncateToWidth(line, width, "");
  return line + " ".repeat(width - vw);
}

function styleStep(t: RunTheme, step: PlanStep): { glyph: string; text: string } {
  switch (step.status) {
    case "completed":
      return { glyph: t.fg("dim", "●"), text: t.fg("dim", step.title) };
    case "in_progress":
      return { glyph: t.fg("text", "●"), text: t.fg("text", t.bold(step.title)) };
    case "pending":
      return { glyph: t.fg("dim", "○"), text: t.fg("muted", step.title) };
    case "failed":
      return { glyph: t.fg("error", "✗"), text: t.fg("error", step.title) };
    case "skipped":
      return { glyph: t.fg("dim", "–"), text: t.fg("dim", step.title) };
  }
}

function buildStatusSummary(t: RunTheme, state: PlanState): string {
  const stats = planStats(state.steps);
  const sep = t.fg("muted", " · ");
  const suffixParts: string[] = [];
  if (state.outcome === "completed" && stats.failed === 0 && stats.completed === stats.total) {
    suffixParts.push(t.fg("muted", `${stats.completed}/${stats.total} completed`));
  } else {
    suffixParts.push(t.fg("muted", `${stats.completed}/${stats.total}`));
    if (stats.failed > 0) suffixParts.push(t.fg("error", `${stats.failed} failed`));
    if (state.outcome === "cancelled") suffixParts.push(t.fg("warning", "cancelled"));
    else if (state.outcome === "completed" && stats.failed === 0 && stats.completed < stats.total) {
      suffixParts.push(t.fg("muted", "paused"));
    }
  }
  return suffixParts.join(sep);
}

function fitSubtitle(title: string, room: number): string | undefined {
  if (!title || title === "Plan") return undefined;
  if (room >= visibleWidth(title)) return title;
  if (room >= 2) {
    const fitted = stripTerminalSequences(truncateToWidth(title, room, "…")).trimEnd();
    if (fitted) return fitted;
  }
  return undefined;
}

function buildCollapsedHeaderBody(t: RunTheme, state: PlanState, maxWidth: number): string {
  const sep = t.fg("muted", " · ");
  const sepWidth = visibleWidth(sep);
  const statusStr = buildStatusSummary(t, state);
  const statusWidth = visibleWidth(statusStr);
  const planStr = t.fg("text", t.bold("Plan"));
  const planWidth = visibleWidth(planStr);

  const parts: string[] = [planStr];
  const room = maxWidth - planWidth - sepWidth - sepWidth - statusWidth;
  const sub = fitSubtitle(state.title, room);
  if (sub) parts.push(t.fg("text", sub));
  parts.push(statusStr);
  return parts.join(sep);
}

function buildExpandedTopBorder(t: RunTheme, state: PlanState, width: number): string {
  const border = (s: string) => t.fg("borderMuted", s);
  const sep = t.fg("muted", " · ");
  const sepWidth = visibleWidth(sep);
  const statusStr = buildStatusSummary(t, state);
  const leftBase = `${border("╭")} ${t.fg("accent", "▾")} ${t.fg("text", t.bold("Plan"))}`;
  const rightStr = `${statusStr} ${border("╮")}`;
  const leftBaseWidth = visibleWidth(leftBase);
  const rightWidth = visibleWidth(rightStr);

  // Reserve 3 columns for `" ─ "` between left title and right status.
  const subRoom = width - leftBaseWidth - rightWidth - 3 - sepWidth;
  const sub = fitSubtitle(state.title, subRoom);
  const leftStr = sub ? `${leftBase}${sep}${t.fg("text", sub)}` : leftBase;
  const leftWidth = visibleWidth(leftStr);

  const fill = width - leftWidth - rightWidth - 2;
  if (fill >= 1) {
    return `${leftStr} ${border("─".repeat(fill))} ${rightStr}`;
  }
  const gap = width - leftWidth - rightWidth;
  if (gap >= 1) {
    return `${leftStr}${" ".repeat(gap)}${rightStr}`;
  }
  // Ultra-narrow fallback: keep the rounded corners and truncate interior cleanly.
  const inner = Math.max(1, width - 4);
  const compact = truncateToWidth(`${t.fg("accent", "▾")} ${t.fg("text", t.bold("Plan"))} ${statusStr}`, inner, "…");
  return padRightNoTruncate(`${border("╭")} ${compact} ${border("╮")}`, width);
}

function buildBoxRow(t: RunTheme, leftPrefix: string, text: string, width: number): string {
  const border = t.fg("borderMuted", "│");
  const rightPad = width >= 6 ? " " : "";
  const rightChrome = `${rightPad}${border}`;
  const rightWidth = visibleWidth(rightChrome);
  const bodyMax = Math.max(0, width - rightWidth);
  const content = padRightNoTruncate(leftPrefix + text, bodyMax);
  return padRightNoTruncate(content + rightChrome, width);
}

/**
 * Collapsible transparent plan widget rendered directly above the Pi editor border.
 * - Expanded: rounded thin-border transparent box (`╭ ▾ Plan · title ─── 0/5 ╮`,
 *   `│ ● Step │`, `╰────────╯`) with no background fill; `▾` and step glyphs align at col 2
 *   (matching Pi's editor cursor and Thought/Run dots), and `Plan` + step text align at col 4.
 * - Collapsed: single clean borderless line (`▸ Plan · title · 0/5`) with `▸` at col 0,
 *   aligned with RunGroup and ThoughtGroup and avoiding an extra horizontal rule above the editor.
 * - Clicking anywhere inside the rendered widget toggles expand/collapse.
 */
export class PlanWidgetComponent implements Component {
  private layoutWidth = 0;
  private hitMinX = 0;
  private hitMaxX = 0;
  private rowCount = 0;
  private isScrollable = false;
  private scrollUpRow = -1;
  private scrollDownRow = -1;

  constructor(
    private readonly store: PlanStore,
    private readonly theme: () => RunTheme,
    private readonly onChanged: () => void,
  ) {}

  invalidate(): void {
    this.layoutWidth = 0;
  }

  handleMouse(event: TuiMouseEvent) {
    const state = this.store.state;
    if (!state) return undefined;
    if (event.y < 0 || event.y >= event.height || event.x < 0 || event.x >= event.width) return undefined;
    if (this.layoutWidth !== event.width) this.render(event.width);
    if (event.x < this.hitMinX || event.x >= this.hitMaxX) return undefined;
    if (event.y >= this.rowCount) return undefined;

    const target = {
      component: this,
      originX: event.screenX - event.x,
      originY: event.screenY - event.y,
      width: event.width,
      height: event.height,
    };

    if (event.type === "wheel") {
      if (!state.expanded || !this.isScrollable) return undefined;
      const rawDelta = typeof event.wheelDelta === "number" && Number.isFinite(event.wheelDelta) ? event.wheelDelta : 0;
      const stepDelta = rawDelta === 0 ? 0 : (rawDelta < 0 ? 1 : -1);
      const moved = stepDelta !== 0 && this.store.scrollBy(stepDelta);
      if (moved) this.onChanged();
      return {
        handled: true as const,
        render: moved,
        target,
      };
    }

    if (event.type !== "click" || event.button !== "left") return undefined;

    if (state.expanded && event.y === this.scrollUpRow) {
      const moved = this.store.scrollBy(-PAGE_SCROLL_STEPS);
      if (moved) this.onChanged();
      return { handled: true as const, render: moved, target };
    }
    if (state.expanded && event.y === this.scrollDownRow) {
      const moved = this.store.scrollBy(PAGE_SCROLL_STEPS);
      if (moved) this.onChanged();
      return { handled: true as const, render: moved, target };
    }

    if (!this.store.toggle()) return undefined;
    this.onChanged();
    return {
      handled: true as const,
      render: true,
      target,
    };
  }

  render(width: number): string[] {
    const state = this.store.state;
    if (!state) {
      this.layoutWidth = Math.max(0, Math.floor(width));
      this.rowCount = 0;
      this.isScrollable = false;
      this.scrollUpRow = -1;
      this.scrollDownRow = -1;
      return [];
    }

    const w = Math.max(1, Math.floor(width));
    this.layoutWidth = w;
    this.hitMinX = 0;
    this.hitMaxX = w;
    this.isScrollable = false;
    this.scrollUpRow = -1;
    this.scrollDownRow = -1;

    const t = this.theme();
    const lines: string[] = [];

    if (!state.expanded) {
      // Collapsed: single clean borderless line aligned with RunGroup / ThoughtGroup (col 0).
      const rightPad = w > INDENT + RIGHT_PAD + 1 ? RIGHT_PAD : 0;
      const innerWidth = Math.max(1, w - rightPad);
      const prefix = `${t.fg("accent", "▸")} `;
      const bodyWidth = Math.max(1, innerWidth - visibleWidth(prefix));
      const body = buildCollapsedHeaderBody(t, state, bodyWidth);
      const wrapped = wrapTextWithAnsi(body, bodyWidth);
      wrapped.forEach((seg, idx) => {
        lines.push(padRightNoTruncate((idx === 0 ? prefix : "  ") + seg, w));
      });
      this.rowCount = lines.length;
      return lines;
    }

    // Expanded: rounded thin-border transparent box with no background fill.
    lines.push(buildExpandedTopBorder(t, state, w));

    const border = t.fg("borderMuted", "│");
    const leftPad = w >= 6 ? " " : "";
    const stepWrapWidth = Math.max(1, w - (w >= 6 ? 6 : 4));
    const stepContPrefix = `${border}${leftPad}  `;

    const maxOffset = Math.max(0, state.steps.length - MAX_VISIBLE_STEPS);
    this.isScrollable = maxOffset > 0;
    const start = this.isScrollable ? Math.max(0, Math.min(maxOffset, state.scrollOffset)) : 0;
    const end = this.isScrollable ? Math.min(state.steps.length, start + MAX_VISIBLE_STEPS) : state.steps.length;
    const hiddenAbove = start;
    const hiddenBelow = state.steps.length - end;

    if (hiddenAbove > 0) {
      this.scrollUpRow = lines.length;
      const hintPrefix = `${border}${leftPad}${t.fg("dim", "↑")} `;
      const hintText = truncateToWidth(t.fg("dim", `${hiddenAbove} earlier`), stepWrapWidth, "…");
      lines.push(buildBoxRow(t, hintPrefix, hintText, w));
    }

    for (let i = start; i < end; i++) {
      const styled = styleStep(t, state.steps[i]);
      const stepFirstPrefix = `${border}${leftPad}${styled.glyph} `;
      const wrapped = wrapTextWithAnsi(styled.text, stepWrapWidth);
      wrapped.forEach((seg, idx) => {
        lines.push(buildBoxRow(t, idx === 0 ? stepFirstPrefix : stepContPrefix, seg, w));
      });
    }

    if (hiddenBelow > 0) {
      this.scrollDownRow = lines.length;
      const hintPrefix = `${border}${leftPad}${t.fg("dim", "↓")} `;
      const hintText = truncateToWidth(t.fg("dim", `${hiddenBelow} more`), stepWrapWidth, "…");
      lines.push(buildBoxRow(t, hintPrefix, hintText, w));
    }

    const bottomCornersWidth = visibleWidth(t.fg("borderMuted", "╰╯"));
    const bottomFill = Math.max(0, w - bottomCornersWidth);
    lines.push(padRightNoTruncate(t.fg("borderMuted", `╰${"─".repeat(bottomFill)}╯`), w));

    this.rowCount = lines.length;
    return lines;
  }
}

export class PlanWidget {
  readonly store = new PlanStore();
  private ctx: ExtensionContext | null = null;
  private tui: TUI | null = null;
  private widgetMounted = false;
  private unsubs: Array<() => void> = [];
  private disposed = false;

  // Stale-plan reminder state (instance-scoped, reset on run/session boundaries and dispose).
  private currentTurnIndex = 0;
  private lastPlanUpdateTurn = 0;
  private toolsSinceUpdate = 0;
  private hasProgressToolSinceUpdate = false;
  private nudgesThisRun = 0;
  private lastNudgedTurn = -1;

  private resetNudgeTracking(resetRunCap = true): void {
    this.lastPlanUpdateTurn = this.currentTurnIndex;
    this.toolsSinceUpdate = 0;
    this.hasProgressToolSinceUpdate = false;
    if (resetRunCap) {
      this.currentTurnIndex = 0;
      this.lastPlanUpdateTurn = 0;
      this.nudgesThisRun = 0;
      this.lastNudgedTurn = -1;
    }
  }

  private buildStalePlanReminder(state: PlanState): string {
    const stats = planStats(state.steps);
    const anchor = buildProgressAnchor(state.steps);
    const detail = anchor ? ` (${anchor})` : "";
    return `[visor_plan] Plan is still at ${stats.completed}/${stats.total}${detail}. If you finished or moved past the current step, update via visor_plan; ignore if still working on it.`;
  }

  install(pi: ExtensionAPI): void {
    this.disposed = false;
    this.resetNudgeTracking(true);
    const track = (unsub: unknown) => {
      if (typeof unsub === "function") this.unsubs.push(unsub as () => void);
    };

    track(pi.on("session_start", (_event, ctx) => {
      this.ctx = ctx;
      this.store.clear();
      this.resetNudgeTracking(true);
      this.syncWidget();
    }));

    track(pi.on("session_tree", (_event, ctx) => {
      this.ctx = ctx;
      this.store.clear();
      this.resetNudgeTracking(true);
      this.syncWidget();
    }));

    track(pi.on("agent_start", (_event, ctx) => {
      this.ctx = ctx;
      this.resetNudgeTracking(true);
    }));

    track(pi.on("turn_start", (event, ctx) => {
      this.ctx = ctx;
      if (typeof event.turnIndex === "number" && Number.isFinite(event.turnIndex)) {
        this.currentTurnIndex = event.turnIndex;
      }
    }));

    track(pi.on("message_start", (event, ctx) => {
      this.ctx = ctx;
      const role = (event.message as { role?: unknown } | undefined)?.role;
      if (role === "user" && this.store.onUserMessage()) {
        this.syncWidget();
      }
    }));

    track(pi.on("tool_result", (event, ctx) => {
      this.ctx = ctx;
      if (this.disposed) return;
      const state = this.store.state;
      if (!state || state.outcome !== "active") return;
      if (event.toolName === PLAN_TOOL_NAME || event.parentToolCallId) return;

      this.toolsSinceUpdate++;
      if (PROGRESS_TOOL_NAMES.has(event.toolName)) {
        this.hasProgressToolSinceUpdate = true;
      }

      if (event.isError) return;
      if (this.nudgesThisRun >= MAX_NUDGES_PER_RUN) return;
      if (this.lastNudgedTurn === this.currentTurnIndex) return;
      if (state.steps.length < 2) return;
      if (!state.steps.some((s) => s.status === "pending")) return;

      const turnsElapsed = this.currentTurnIndex - this.lastPlanUpdateTurn;
      const backoff = this.nudgesThisRun * NUDGE_BACKOFF_TURNS;
      const minTurns = (this.hasProgressToolSinceUpdate ? PROGRESS_MIN_TURNS : READONLY_MIN_TURNS) + backoff;
      const minTools = this.hasProgressToolSinceUpdate ? PROGRESS_MIN_TOOLS : READONLY_MIN_TOOLS;
      if (turnsElapsed < minTurns || this.toolsSinceUpdate < minTools) return;

      this.nudgesThisRun++;
      this.lastNudgedTurn = this.currentTurnIndex;
      this.resetNudgeTracking(false);

      const reminder = this.buildStalePlanReminder(state);
      const content = Array.isArray(event.content) ? [...event.content] : [];
      const lastIdx = content.length - 1;
      if (lastIdx >= 0 && content[lastIdx]?.type === "text") {
        const last = content[lastIdx];
        content[lastIdx] = { ...last, text: `${last.text}\n${reminder}` };
      } else {
        content.push({ type: "text", text: reminder });
      }
      return event.structuredContent !== undefined
        ? { content, structuredContent: event.structuredContent }
        : { content };
    }));

    track(pi.on("agent_settled", (event, ctx) => {
      this.ctx = ctx;
      this.resetNudgeTracking(true);
      if (this.store.settle(Boolean(event.aborted))) {
        this.syncWidget();
      }
    }));

    track(pi.on("session_shutdown", () => {
      this.clearWidget();
    }));

    if (pi.events && typeof pi.events.on === "function") {
      track(pi.events.on(PLAN_EVENT_CHANNEL, (payload) => {
        if (this.disposed) return;
        const result = this.store.apply(payload);
        if (result.ok) {
          this.resetNudgeTracking(false);
          this.syncWidget();
        }
      }));
    }

    if (typeof pi.registerTool === "function") {
      pi.registerTool({
        name: PLAN_TOOL_NAME,
        label: "Visor Plan",
        description:
          "Create or update the live task progress plan displayed above the editor. Pass 'steps' to create/replace the plan (or [] to clear when requested), or 'updates' to cheaply update step statuses mid-run. Finished plans stay visible and auto-collapse.",
        promptSnippet: "Show and update a live step-by-step progress plan above the editor.",
        promptGuidelines: [
          "Use visor_plan(steps: [...]) at the start of multi-step tasks (2+ steps; skip single-step or quick Q&A) with concise high-level steps and step 1 marked in_progress",
          "Update visor_plan immediately as you finish a step and move to the next using lightweight updates (e.g. updates: [{ step: 1, status: 'completed' }, { step: 2, status: 'in_progress' }]). Keep usually one step in_progress, never save all checkoffs for the end, and call visor_plan in parallel with work tools in the same turn to avoid extra turns. Finalize all statuses before finishing; do not clear finished plans unless asked",
        ],
        parameters: PLAN_TOOL_PARAMETERS as never,
        execute: async (_toolCallId, params, _signal, _onUpdate, ctx) => {
          this.ctx = ctx;
          const result = this.store.apply(params);
          if (!result.ok) {
            return {
              content: [{ type: "text", text: result.error }],
              details: { ok: false, error: result.error },
              isError: true,
            };
          }
          this.resetNudgeTracking(false);
          this.syncWidget();
          const stats = this.store.state ? planStats(this.store.state.steps) : undefined;
          return {
            content: [{ type: "text", text: result.summary }],
            details: {
              ok: true,
              cleared: result.cleared,
              title: this.store.state?.title,
              stats,
            },
          };
        },
      });
    }
  }

  /** Toggle expand/collapse via `/visor plan`. Returns false if no plan is active. */
  toggle(ctx?: ExtensionContext): boolean {
    if (ctx) this.ctx = ctx;
    if (!this.store.toggle()) return false;
    this.syncWidget();
    return true;
  }

  private syncWidget(): void {
    const ui = this.ctx?.ui;
    if (!ui || typeof ui.setWidget !== "function") return;
    if (!this.store.state) {
      this.clearWidget();
      return;
    }
    if (!this.widgetMounted) {
      ui.setWidget(
        PLAN_WIDGET_KEY,
        (tui: TUI, theme: Theme) => {
          this.tui = tui;
          return new PlanWidgetComponent(
            this.store,
            () => theme,
            () => { this.tui?.requestRender(); },
          );
        },
        { placement: "aboveEditor" },
      );
      this.widgetMounted = true;
    }
    this.tui?.requestRender();
  }

  private clearWidget(): void {
    if (this.widgetMounted) {
      try { this.ctx?.ui?.setWidget?.(PLAN_WIDGET_KEY, undefined); } catch {}
      this.widgetMounted = false;
    }
    this.tui?.requestRender();
  }

  dispose(): void {
    this.disposed = true;
    this.store.clear();
    this.resetNudgeTracking(true);
    this.clearWidget();
    for (const unsub of this.unsubs.splice(0).reverse()) {
      try { unsub(); } catch {}
    }
    this.ctx = null;
    this.tui = null;
  }
}
