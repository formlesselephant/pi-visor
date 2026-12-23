import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth, wrapTextWithAnsi, type Component, type TUI, type TuiMouseEvent } from "@earendil-works/pi-tui";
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

export interface PlanPayload {
  title?: string;
  steps: PlanStep[];
}

export type PlanOutcome = "active" | "completed" | "cancelled";

export interface PlanState {
  title: string;
  steps: PlanStep[];
  outcome: PlanOutcome;
  expanded: boolean;
  manualOverride: boolean;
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
const MAX_TITLE_CHARS = 80;
const MAX_STEP_CHARS = 320;
const MAX_STEPS = 100;
const INDENT = 2;
const RIGHT_PAD = 2;

const PLAN_TOOL_PARAMETERS = {
  type: "object",
  additionalProperties: false,
  required: ["steps"],
  properties: {
    title: {
      type: "string",
      description:
        'Optional panel heading. Defaults to "Plan"; whitespace is trimmed and titles longer than 80 characters are truncated.',
    },
    steps: {
      type: "array",
      description:
        "Complete ordered list of steps replacing the current plan. Pass [] to clear and hide the panel.",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["title", "status"],
        properties: {
          id: {
            type: "string",
            description: "Optional stable identifier for the step.",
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
    const cleaned = collapseLine(raw.title, MAX_TITLE_CHARS);
    if (cleaned) title = cleaned;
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
      if (id) step.id = id;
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

function summarizePlan(title: string, steps: readonly PlanStep[]): string {
  const stats = planStats(steps);
  const parts = [`${stats.completed}/${stats.total} completed`];
  if (stats.failed > 0) parts.push(`${stats.failed} failed`);
  return `${title} updated: ${parts.join(", ")}`;
}

/** Pure state store for the live bottom-pinned plan panel. */
export class PlanStore {
  private current: PlanState | null = null;

  get state(): PlanState | null {
    return this.current;
  }

  apply(raw: unknown): PlanApplyResult {
    const normalized = normalizePlanPayload(raw);
    if (!normalized.ok) return normalized;
    if (normalized.value === null) {
      this.current = null;
      return { ok: true, cleared: true, summary: "Plan cleared" };
    }
    const { title, steps } = normalized.value;
    const prev = this.current;
    const shouldReopen = !prev || prev.outcome !== "active";
    this.current = {
      title,
      steps,
      outcome: "active",
      expanded: shouldReopen ? true : (prev.manualOverride ? prev.expanded : true),
      manualOverride: shouldReopen ? false : prev.manualOverride,
    };
    return { ok: true, cleared: false, summary: summarizePlan(title, steps) };
  }

  settle(aborted: boolean): boolean {
    if (!this.current) return false;
    const stats = planStats(this.current.steps);
    this.current.outcome = aborted ? "cancelled" : "completed";
    if (stats.failed > 0) {
      this.current.expanded = true;
    } else if (!this.current.manualOverride) {
      this.current.expanded = false;
    }
    return true;
  }

  onUserMessage(): boolean {
    if (!this.current || this.current.outcome === "active") return false;
    this.current = null;
    return true;
  }

  toggle(): boolean {
    if (!this.current) return false;
    this.current.expanded = !this.current.expanded;
    this.current.manualOverride = true;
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

function buildHeaderBody(t: RunTheme, state: PlanState): string {
  const stats = planStats(state.steps);
  const sep = t.fg("muted", " · ");
  const parts: string[] = [t.fg("text", t.bold(state.title))];
  if (state.outcome === "completed" && stats.failed === 0) {
    parts.push(t.fg("muted", `${stats.completed}/${stats.total} completed`));
  } else {
    parts.push(t.fg("muted", `${stats.completed}/${stats.total}`));
    if (stats.failed > 0) parts.push(t.fg("error", `${stats.failed} failed`));
    if (state.outcome === "cancelled") parts.push(t.fg("warning", "cancelled"));
  }
  return parts.join(sep);
}

/**
 * Borderless left-guide plan widget rendered above the Pi editor.
 * - Left 2-col indent, right 2-col margin, no closed right border or corners.
 * - `▾`, `▸`, `▴`, and `│` stay fixed at column 2; `Plan` and `Collapse` start at column 4.
 * - Narrow terminals wrap multi-line with `wrapTextWithAnsi` (never truncate).
 * - Leaves one blank line below before the Pi editor border.
 */
export class PlanWidgetComponent implements Component {
  private layoutWidth = 0;
  private hitMinX = 0;
  private hitMaxX = 0;
  private headerRows = new Set<number>();
  private footerRows = new Set<number>();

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
    if (event.type !== "click" || event.button !== "left") return undefined;
    if (event.y < 0 || event.y >= event.height || event.x < 0 || event.x >= event.width) return undefined;
    if (this.layoutWidth !== event.width) this.render(event.width);
    if (event.x < this.hitMinX || event.x >= this.hitMaxX) return undefined;

    let changed = false;
    if (this.headerRows.has(event.y)) {
      changed = this.store.toggle();
    } else if (state.expanded && this.footerRows.has(event.y)) {
      changed = this.store.collapse();
    }
    if (!changed) return undefined;
    this.onChanged();
    return {
      handled: true as const,
      render: true,
      target: {
        component: this,
        originX: event.screenX - event.x,
        originY: event.screenY - event.y,
        width: event.width,
        height: event.height,
      },
    };
  }

  render(width: number): string[] {
    this.headerRows.clear();
    this.footerRows.clear();
    const state = this.store.state;
    if (!state) {
      this.layoutWidth = Math.max(0, Math.floor(width));
      return [];
    }

    const w = Math.max(1, Math.floor(width));
    this.layoutWidth = w;
    const leftIndent = w > INDENT + 2 ? INDENT : 0;
    const rightPad = w > leftIndent + RIGHT_PAD + 1 ? RIGHT_PAD : 0;
    const innerWidth = Math.max(1, w - leftIndent - rightPad);
    this.hitMinX = leftIndent;
    this.hitMaxX = w - rightPad;

    const t = this.theme();
    const indent = " ".repeat(leftIndent);
    const guide = t.fg("borderMuted", "│");
    const lines: string[] = [];

    // Header (arrow at col 2, title text at col 4; wrapped continuations align at col 4)
    const arrow = state.expanded ? "▾" : "▸";
    const headerFirstPrefix = `${indent}${t.fg("accent", arrow)} `;
    const headerContPrefix = state.expanded ? `${indent}${guide} ` : `${indent}  `;
    const headerWrapWidth = Math.max(1, innerWidth - 2);
    const headerLines = wrapTextWithAnsi(buildHeaderBody(t, state), headerWrapWidth);
    headerLines.forEach((seg, idx) => {
      this.headerRows.add(lines.length);
      lines.push(padRightNoTruncate((idx === 0 ? headerFirstPrefix : headerContPrefix) + seg, w));
    });

    if (state.expanded) {
      // Step rows (`  │ <glyph> <title>`, continuations `  │   <text>`)
      const stepContPrefix = `${indent}${guide}   `;
      const stepWrapWidth = Math.max(1, innerWidth - 4);
      for (const step of state.steps) {
        const styled = styleStep(t, step);
        const stepFirstPrefix = `${indent}${guide} ${styled.glyph} `;
        const wrapped = wrapTextWithAnsi(styled.text, stepWrapWidth);
        wrapped.forEach((seg, idx) => {
          lines.push(padRightNoTruncate((idx === 0 ? stepFirstPrefix : stepContPrefix) + seg, w));
        });
      }

      // Footer (`  ▴ Collapse`, aligned with `▾` and `Plan`)
      const footerFirstPrefix = `${indent}${t.fg("accent", "▴")} `;
      const footerContPrefix = `${indent}  `;
      const footerLines = wrapTextWithAnsi(t.fg("muted", "Collapse"), Math.max(1, innerWidth - 2));
      footerLines.forEach((seg, idx) => {
        this.footerRows.add(lines.length);
        lines.push(padRightNoTruncate((idx === 0 ? footerFirstPrefix : footerContPrefix) + seg, w));
      });
    }

    // One trailing blank row above Pi's editor top border.
    lines.push("");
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

  install(pi: ExtensionAPI): void {
    this.disposed = false;
    const track = (unsub: unknown) => {
      if (typeof unsub === "function") this.unsubs.push(unsub as () => void);
    };

    track(pi.on("session_start", (_event, ctx) => {
      this.ctx = ctx;
      this.store.clear();
      this.syncWidget();
    }));

    track(pi.on("session_tree", (_event, ctx) => {
      this.ctx = ctx;
      this.store.clear();
      this.syncWidget();
    }));

    track(pi.on("message_start", (event, ctx) => {
      this.ctx = ctx;
      const role = (event.message as { role?: unknown } | undefined)?.role;
      if (role === "user" && this.store.onUserMessage()) {
        this.syncWidget();
      }
    }));

    track(pi.on("agent_settled", (event, ctx) => {
      this.ctx = ctx;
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
        if (result.ok) this.syncWidget();
      }));
    }

    if (typeof pi.registerTool === "function") {
      pi.registerTool({
        name: PLAN_TOOL_NAME,
        label: "Visor Plan",
        description:
          "Replace the entire task progress plan displayed above the editor. Each call overwrites the previous plan; pass an empty steps array to clear and hide the panel.",
        promptSnippet: "Show and update a live step-by-step progress plan above the editor.",
        promptGuidelines: [
          "Use visor_plan for multi-step tasks (including straightforward 2+ step work, skipping single-step or quick Q&A tasks); keep steps concise and high-level rather than granular sub-steps",
          "Always send the full step list on each visor_plan update, batching transitions in one call (e.g., mark the finished step completed and the next in_progress together) and finalizing all statuses (completed, failed, or skipped) before finishing",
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
    this.clearWidget();
    for (const unsub of this.unsubs.splice(0).reverse()) {
      try { unsub(); } catch {}
    }
    this.ctx = null;
    this.tui = null;
  }
}
