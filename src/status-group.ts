import { truncateToWidth, type Component, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { fitLine, wrapped, type ThemeSource } from "./run-style.js";

const INDENT = 2;
const RIGHT_PAD = 2;

export const LONG_STATUS_MIN_LINES = 4;
export type NoticeKind = "status" | "warning" | "error";

export function normalizeStatusLines(message: string): string[] {
  if (!message || !message.trim()) return [];
  return message.replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/\n+$/, "").split("\n");
}

export function isLongStatusMessage(message: unknown): message is string {
  return typeof message === "string" && normalizeStatusLines(message).length >= LONG_STATUS_MIN_LINES;
}

/**
 * Lightweight collapsible container for long multi-line top-level `showStatus`, `showWarning`, and `showError`
 * outputs. Starts expanded so the user can read it immediately, then auto-collapses when subsequent transcript
 * activity arrives (unless manually toggled).
 * Aligns flush with RunGroup & ThoughtGroup: `▾/▸/│/▴` at column 0, content at column 2, 2-col right margin.
 */
export class StatusGroup implements Component {
  readonly __visorStatusGroup = true;
  readonly children: Component[];
  private readonly lines: string[];
  private _expanded: boolean;
  private manualOverride = false;
  private layoutWidth = 0;
  private rowCount = 0;
  private hitMaxX = 0;
  private collapseRow = -1;

  constructor(
    readonly message: string,
    originalChildren: readonly Component[],
    private readonly theme: ThemeSource,
    expanded = true,
    readonly kind: NoticeKind = "status",
  ) {
    this.children = [...originalChildren];
    this.lines = normalizeStatusLines(message);
    this._expanded = expanded;
  }

  get expanded(): boolean {
    return this._expanded;
  }

  get lineCount(): number {
    return this.lines.length;
  }

  /** Automatic expand/collapse (e.g. next turn, assistant output, tool run, settlement). Respects manual toggle. */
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

  handleMouse(event: TuiMouseEvent) {
    if (event.type !== "click" || event.button !== "left") return undefined;
    if (event.y < 0 || event.y >= event.height || event.x < 0 || event.x >= event.width) return undefined;
    if (this.layoutWidth !== event.width) this.render(event.width);
    if (event.y >= this.rowCount || event.x < 0 || event.x >= this.hitMaxX) return undefined;

    if (event.y === 0 || (this._expanded && event.y === this.collapseRow)) {
      this.toggle();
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
    return undefined;
  }

  render(width: number): string[] {
    this.collapseRow = -1;
    const w = Math.max(1, Math.floor(width));
    this.layoutWidth = w;
    if (!this.lines.length) {
      this.rowCount = 0;
      return [];
    }

    const rightPad = w > INDENT + RIGHT_PAD ? RIGHT_PAD : 0;
    const innerWidth = Math.max(1, w - INDENT - rightPad);
    this.hitMaxX = w - rightPad;

    const t = this.theme();
    const arrow = t.fg("accent", this._expanded ? "▾" : "▸");
    const dot = this.kind === "error"
      ? t.fg("error", "✗")
      : this.kind === "warning"
        ? t.fg("warning", "●")
        : t.fg("dim", "●");
    const headLabel = this.kind === "error"
      ? t.fg("error", "Error")
      : this.kind === "warning"
        ? t.fg("warning", "Warning")
        : t.fg("muted", "Status");
    const bodyColor = this.kind === "error"
      ? "error"
      : this.kind === "warning"
        ? "warning"
        : "dim";
    const countMeta = t.fg("muted", ` · ${this.lines.length} lines`);
    const preview = !this._expanded
      ? this.lines.find((line) => line.trim().length > 0)?.trim()
      : undefined;
    const previewPart = preview ? t.fg("dim", ` · ${preview}`) : "";
    const header = `${arrow} ${dot} ${headLabel}${countMeta}${previewPart}`;
    const out: string[] = [fitLine(truncateToWidth(header, Math.max(1, w - rightPad), "…"), w)];

    if (this._expanded) {
      const guide = t.fg("borderMuted", "│");
      const padRight = " ".repeat(Math.max(0, w - INDENT - innerWidth));
      for (const line of this.lines) {
        const rows = line.length > 0 ? wrapped(t.fg(bodyColor, line), innerWidth) : [""];
        for (const row of rows) {
          out.push(`${guide} ${fitLine(row, innerWidth)}${padRight}`);
        }
      }
      this.collapseRow = out.length;
      const collapse = `${t.fg("accent", "▴")} ${t.fg("muted", "Collapse")}`;
      out.push(fitLine(truncateToWidth(collapse, Math.max(1, w - rightPad), "…"), w));
    }

    this.rowCount = out.length;
    return out;
  }
}
