import { truncateToWidth, type Component, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { formatDurSettled, formatDurShort, formatTokensShort } from "./format.js";
import { fitLine, type ThemeSource } from "./run-style.js";
import type { ThoughtLine } from "./thinking.js";

type AssistantWithThoughts = Component & {
  contentContainer?: { children?: Array<Component & { __visorThoughtLine?: boolean }> };
};

interface ThoughtRowLayout {
  line: ThoughtLine;
  start: number;
  height: number;
  width: number;
}

const INDENT = 2;
const RIGHT_PAD = 2;

export function extractThoughtLines(component: Component): ThoughtLine[] {
  const children = (component as AssistantWithThoughts).contentContainer?.children;
  if (!Array.isArray(children)) return [];
  return children.filter((child): child is ThoughtLine => (child as { __visorThoughtLine?: boolean }).__visorThoughtLine === true);
}

/**
 * Compact collapsible container for 2+ consecutive standalone pure-thought assistant turns
 * when no subsequent tool call adopts them into a RunGroup.
 * Aligns flush with RunGroup & PlanWidget: `▾/▸/│/▴` at column 0, content at column 2, 2-col right margin.
 * If only 1 actual ThoughtLine is present, renders it directly without a `1 thought` wrapper.
 */
export class ThoughtGroup implements Component {
  readonly __visorThoughtGroup = true;
  readonly children: Component[] = [];
  private _expanded: boolean;
  private manualOverride = false;
  private layoutWidth = 0;
  private rowCount = 0;
  private hitMaxX = 0;
  private collapseRow = -1;
  private singleLine?: ThoughtLine;
  private rows: ThoughtRowLayout[] = [];

  constructor(private readonly theme: ThemeSource, expanded = false) {
    this._expanded = expanded;
  }

  get expanded(): boolean {
    return this._expanded;
  }

  get count(): number {
    return this.children.length;
  }

  add(component: Component): void {
    if (!this.children.includes(component)) this.children.push(component);
  }

  remove(component: Component): boolean {
    const idx = this.children.indexOf(component);
    if (idx < 0) return false;
    this.children.splice(idx, 1);
    return true;
  }

  drain(): Component[] {
    return this.children.splice(0);
  }

  /** Automatic expand/collapse (e.g. prose arrival, user turn, settlement). Respects manual toggle. */
  setAutoExpanded(expanded: boolean): void {
    if (this.manualOverride) return;
    this._expanded = expanded;
  }

  /** Explicit user/command expand/collapse (e.g. `/visor open` / `/visor close`). */
  setManualExpanded(expanded: boolean): void {
    this._expanded = expanded;
    this.manualOverride = true;
  }

  toggle(): void {
    this._expanded = !this._expanded;
    this.manualOverride = true;
  }

  invalidate(): void {
    this.layoutWidth = 0;
    for (const child of this.children) child.invalidate?.();
  }

  thoughtLines(): ThoughtLine[] {
    const all: ThoughtLine[] = [];
    for (const child of this.children) {
      all.push(...extractThoughtLines(child));
    }
    return all;
  }

  handleMouse(event: TuiMouseEvent) {
    if (event.type !== "click" || event.button !== "left") return undefined;
    if (event.y < 0 || event.y >= event.height || event.x < 0 || event.x >= event.width) return undefined;
    if (this.layoutWidth !== event.width) this.render(event.width);
    if (event.y >= this.rowCount || event.x < 0 || event.x >= this.hitMaxX) return undefined;

    const handled = () => ({
      handled: true as const,
      render: true,
      target: {
        component: this,
        originX: event.screenX - event.x,
        originY: event.screenY - event.y,
        width: event.width,
        height: event.height,
      },
    });

    if (this.singleLine) {
      const res = this.singleLine.handleMouse({
        ...event,
        height: this.rowCount,
      });
      return res?.handled ? handled() : undefined;
    }

    if (event.y === 0 || (this._expanded && event.y === this.collapseRow)) {
      this.toggle();
      return handled();
    }

    if (this._expanded) {
      const hit = this.rows.find((entry) => event.y >= entry.start && event.y < entry.start + entry.height);
      if (hit && event.x >= INDENT && event.x < INDENT + hit.width) {
        const res = hit.line.handleMouse({
          ...event,
          x: event.x - INDENT,
          y: event.y - hit.start,
          width: hit.width,
          height: hit.height,
        });
        if (res?.handled) return handled();
      }
    }
    return undefined;
  }

  render(width: number): string[] {
    this.rows = [];
    this.collapseRow = -1;
    this.singleLine = undefined;
    const lines = this.thoughtLines();
    const w = Math.max(1, Math.floor(width));
    this.layoutWidth = w;
    if (!lines.length) {
      this.rowCount = 0;
      return [];
    }

    // Never render a `▸ ● 1 thought` wrapper: pass through single thought directly.
    if (lines.length === 1) {
      this.singleLine = lines[0];
      const rendered = lines[0].render(w);
      this.rowCount = rendered.length;
      this.hitMaxX = w;
      return rendered;
    }

    const rightPad = w > INDENT + RIGHT_PAD ? RIGHT_PAD : 0;
    const innerWidth = Math.max(1, w - INDENT - rightPad);
    this.hitMaxX = w - rightPad;

    let anyLive = false;
    let totalDurMs = 0;
    let hasDur = false;
    let totalTokens = 0;
    for (const line of lines) {
      const m = line.metrics?.();
      if (!m) continue;
      if (m.live) anyLive = true;
      if (typeof m.durMs === "number" && Number.isFinite(m.durMs)) {
        totalDurMs += m.durMs;
        hasDur = true;
      }
      if (typeof m.tokens === "number" && Number.isFinite(m.tokens)) {
        totalTokens += m.tokens;
      }
    }

    const t = this.theme();
    const arrow = t.fg("accent", this._expanded ? "▾" : "▸");
    const dot = t.fg(anyLive ? "text" : "dim", "●");
    const countLabel = `${lines.length} thoughts`;
    const headLabel = anyLive ? t.fg("text", "Thinking") : t.fg("text", countLabel);
    const stats: string[] = [];
    if (anyLive) stats.push(countLabel);
    if (hasDur) stats.push(anyLive ? formatDurShort(totalDurMs) : formatDurSettled(totalDurMs));
    if (totalTokens > 0) stats.push(`~${formatTokensShort(totalTokens)} out`);
    const meta = stats.length ? t.fg("muted", ` · ${stats.join(" · ")}`) : "";
    const header = `${arrow} ${dot} ${headLabel}${meta}`;
    const out: string[] = [fitLine(truncateToWidth(header, Math.max(1, w - rightPad), "…"), w)];

    if (this._expanded) {
      const guide = t.fg("borderMuted", "│");
      const padRight = " ".repeat(Math.max(0, w - INDENT - innerWidth));
      for (const line of lines) {
        const rendered = line.renderInFrame ? line.renderInFrame(innerWidth) : line.render(innerWidth);
        if (!rendered.length) continue;
        const start = out.length;
        for (const row of rendered) {
          out.push(`${guide} ${fitLine(row, innerWidth)}${padRight}`);
        }
        this.rows.push({ line, start, height: rendered.length, width: innerWidth });
      }
      this.collapseRow = out.length;
      const collapse = `${t.fg("accent", "▴")} ${t.fg("muted", "Collapse")}`;
      out.push(fitLine(truncateToWidth(collapse, Math.max(1, w - rightPad), "…"), w));
    }

    this.rowCount = out.length;
    return out;
  }
}
