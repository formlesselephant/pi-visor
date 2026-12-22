import type { AssistantMessageComponent, ToolExecutionComponent } from "@earendil-works/pi-coding-agent";
import { type Component, type TuiMouseEvent, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { stripAnsi } from "./format.js";
import { continuousChildPaint } from "./child-paint.js";
import { timingParts, type RecordedTiming, type ThemeSource } from "./run-style.js";
import { ownsTool, setGroupedToolPresentation, type GroupToolPresentation } from "./tool-display.js";
import type { ThoughtLine } from "./thinking.js";

export interface RunChild {
  readonly component: Component;
  readonly kind: "tool" | "note" | "row";
  readonly revision: number;
  readonly settled: boolean;
  readonly failed: boolean;
  readonly stopped: boolean;
  render(width: number): readonly string[];
  invalidate(): void;
}

/** Observe real component updates, including native renderer asynchronous invalidation. */
class RevisionObserver {
  revision = 0;
  private undo: Array<() => void> = [];
  protected observe(component: object, names: string[]): void {
    const target = component as Record<string, unknown>;
    for (const name of names) {
      const original = target[name];
      if (typeof original !== "function") continue;
      const descriptor = Object.getOwnPropertyDescriptor(target, name);
      const self = this;
      target[name] = function (this: object, ...args: unknown[]) {
        try { return original.apply(this, args); }
        finally { self.revision++; }
      };
      this.undo.push(() => {
        if (descriptor) Object.defineProperty(target, name, descriptor);
        else delete target[name];
      });
    }
  }
  protected restore(): void {
    for (const undo of this.undo.reverse()) undo();
    this.undo = [];
  }
}

type ToolInternals = {
  toolName: string;
  result?: { isError?: boolean };
  isPartial: boolean;
  contentBox: {
    paddingX?: number;
    paddingY: number;
    bgFn?: unknown;
    setBgFn?: (fn: unknown) => void;
    setPaddingX?: (pad: number) => void;
    invalidate(): void;
  };
};

/** Group-only shell adapter; the native tool renderer and expand methods stay in charge. */
export class ToolRunChild extends RevisionObserver implements RunChild {
  readonly kind = "tool";
  readonly presentation: GroupToolPresentation;
  touched = false;
  private readonly native: ToolInternals;
  private readonly oldPadding: number;
  private readonly oldPaddingX?: number;
  private readonly oldBgFn?: unknown;
  private readonly origSetBgFn?: (fn: unknown) => void;
  private readonly origSetPaddingX?: (pad: number) => void;
  private readonly owned: boolean;
  constructor(readonly component: ToolExecutionComponent, metadata: GroupToolPresentation = {}) {
    super();
    this.native = component as unknown as ToolInternals;
    this.owned = ownsTool(this.native.toolName);
    const box = this.native.contentBox;
    this.oldPadding = box.paddingY;
    this.oldPaddingX = box.paddingX;
    this.oldBgFn = box.bgFn;
    this.origSetBgFn = box.setBgFn;
    this.origSetPaddingX = box.setPaddingX;
    this.presentation = { ...metadata };
    if (this.owned) {
      box.paddingY = 0;
      if (this.origSetPaddingX) this.origSetPaddingX.call(box, 0);
      else box.paddingX = 0;
      box.setPaddingX = () => {};
      if (this.origSetBgFn) this.origSetBgFn.call(box, undefined);
      else box.bgFn = undefined;
      box.setBgFn = () => {};
      setGroupedToolPresentation(component, this.presentation);
      component.invalidate();
    }
    this.observe(component, ["updateDisplay", "updateArgs", "setArgsComplete", "markExecutionStarted", "updateResult", "setExpanded", "invalidate"]);
  }
  get settled(): boolean { return this.native.result !== undefined && !this.native.isPartial; }
  get failed(): boolean { return !!this.native.result?.isError && !this.stopped; }
  get stopped(): boolean { return !!this.presentation.stopped; }
  setMetadata(metadata: GroupToolPresentation): void {
    Object.assign(this.presentation, metadata);
    this.component.invalidate();
  }
  setExpanded(expanded: boolean): void {
    this.presentation.errorFocus = false;
    this.presentation.errorTruncated = false;
    this.component.setExpanded(expanded);
  }
  focusError(): void {
    this.presentation.errorFocus = true;
    this.component.setExpanded(true);
  }
  render(width: number): readonly string[] {
    const lines = this.component.render(width);
    // Pi prepends a Spacer(1). RunGroup owns the inter-child gap instead.
    if (!this.owned) return lines;
    const start = lines.length && !stripAnsi(lines[0]).trim() ? 1 : 0;
    const painted: string[] = [];
    for (let i = start; i < lines.length; i++) painted.push(continuousChildPaint(lines[i]));
    return painted;
  }
  handleMouse(event: TuiMouseEvent): ReturnType<ToolExecutionComponent["handleMouse"]> {
    const offset = this.owned ? 1 : 0;
    // RunGroup removes only the native leading Spacer; put it back in the
    // coordinate space before forwarding to Pi's own MouseRegions.
    return this.component.handleMouse?.({ ...event, y: event.y + offset, height: event.height + offset });
  }
  invalidate(): void { this.component.invalidate(); }
  detach(): void {
    this.restore();
    if (this.owned) {
      const box = this.native.contentBox;
      box.paddingY = this.oldPadding;
      if (this.origSetPaddingX) {
        box.setPaddingX = this.origSetPaddingX;
        if (this.oldPaddingX !== undefined) this.origSetPaddingX.call(box, this.oldPaddingX);
      } else if (this.oldPaddingX !== undefined) {
        box.paddingX = this.oldPaddingX;
      }
      if (this.origSetBgFn) {
        box.setBgFn = this.origSetBgFn;
        this.origSetBgFn.call(box, this.oldBgFn);
      } else {
        box.bgFn = this.oldBgFn;
      }
      setGroupedToolPresentation(this.component);
      this.component.invalidate();
    }
  }
}

type AssistantInternals = {
  lastMessage?: { timestamp?: number; content: Array<{ type: string; text?: string }> };
  isStreaming: boolean;
  contentContainer: { children: Array<Component & { __visorThoughtLine?: boolean }> };
};

/** A wrapper state, not AssistantMessageComponent.setExpanded (which means thinking). */
export class CommentaryRunChild extends RevisionObserver implements RunChild {
  // D11: preserve the original member and its timestamp/order, but count and
  // render a commentary shell only once visible text actually exists.
  get kind(): "note" | "row" { return this.text().trim() ? "note" : "row"; }
  readonly failed = false;
  readonly stopped = false;
  expanded = false;
  private metadata: RecordedTiming;
  private readonly native: AssistantInternals;
  private thoughtCache?: { width: number; revision: number; rows: Array<{ component: ThoughtLine; start: number; height: number; width: number; x: number }> };
  constructor(readonly component: AssistantMessageComponent, private readonly theme: ThemeSource, timing: RecordedTiming = {}) {
    super();
    this.native = component as unknown as AssistantInternals;
    this.metadata = { ...timing };
    this.observe(component, ["updateContent", "invalidate"]);
  }
  get settled(): boolean { return !this.native.isStreaming; }
  setMetadata(timing: RecordedTiming): void { this.metadata = { ...timing }; this.revision++; }
  setGroupExpanded(expanded: boolean): void {
    if (this.expanded === expanded) return;
    this.expanded = expanded;
    this.revision++;
  }
  get thoughtLines(): ThoughtLine[] {
    return this.native.contentContainer.children.filter((child) => child.__visorThoughtLine === true) as ThoughtLine[];
  }
  /** Slice 3 uses these row ranges to retain the thought line's own click meaning. */
  thoughtLayout(width: number): Array<{ component: ThoughtLine; start: number; height: number; width: number; x: number }> {
    if (this.thoughtCache?.width !== width || this.thoughtCache.revision !== this.revision) this.render(width);
    return this.thoughtCache?.rows ?? [];
  }
  private text(): string {
    return (this.native.lastMessage?.content ?? []).filter((block) => block.type === "text" && typeof block.text === "string")
      .map((block) => block.text!).join("\n");
  }
  private footer(): string {
    const text = this.text();
    const count = text.split("\n").filter((line) => line.trim()).length;
    const parts = timingParts({ durationMs: this.metadata.durationMs }, true);
    return this.theme().fg("muted", `  ${count} line${count === 1 ? "" : "s"}${parts.map((part) => ` · ${part}`).join("")}`);
  }
  render(width: number): string[] {
    // Tool-only messages add no row. Thought-only messages expose exactly the
    // existing managed thought component, with its own expansion meaning.
    const rows: Array<{ component: ThoughtLine; start: number; height: number; width: number; x: number }> = [];
    const thoughts = (availableWidth: number, start: number, x: number) => {
      const pad = x > 0 ? " ".repeat(x) : "";
      const innerWidth = Math.max(1, availableWidth - x);
      return this.thoughtLines.flatMap((component) => {
        const raw = component.renderInFrame ? component.renderInFrame(innerWidth) : component.render(innerWidth);
        const lines = pad ? raw.map((line) => (line ? pad + line : line)) : raw;
        rows.push({ component, start, height: lines.length, width: innerWidth, x });
        start += lines.length;
        return lines;
      });
    };
    if (this.kind === "row") {
      const lines = thoughts(width, 0, 0);
      this.thoughtCache = { width, revision: this.revision, rows };
      return lines;
    }
    const t = this.theme();
    const text = this.text();
    const firstLine = text.split("\n").map((l) => l.trim()).find(Boolean) ?? "";
    const header = `${t.fg("dim", "●")} ${t.fg("text", t.bold("Commentary"))}${firstLine ? " " + t.fg("muted", firstLine) : ""}`;
    const contentWidth = Math.max(1, width);
    const lines = [truncateToWidth(header, contentWidth, "…"), ...wrapTextWithAnsi(this.footer(), contentWidth)];
    if (this.expanded) {
      const bodyIndent = "  ";
      const bodyWidth = Math.max(1, contentWidth - bodyIndent.length);
      lines.push(...thoughts(contentWidth, lines.length, bodyIndent.length));
      lines.push(...wrapTextWithAnsi(t.fg("muted", text), bodyWidth).map((line) => (line ? bodyIndent + line : line)));
    }
    this.thoughtCache = { width, revision: this.revision, rows };
    return lines;
  }
  invalidate(): void { this.component.invalidate(); }
  detach(): void { this.restore(); }
}

/** Status/custom rows participate in ordering, never tool/note counts or expansion. */
export class AuxiliaryRunChild extends RevisionObserver implements RunChild {
  readonly kind = "row";
  // Custom/status rows have no settlement lifecycle; never cache unknown state.
  readonly settled = false;
  readonly failed = false;
  readonly stopped = false;
  constructor(readonly component: Component) { super(); this.observe(component, ["invalidate"]); }
  render(width: number): readonly string[] {
    const lines = this.component.render(width);
    // Strip an uncolored leading Spacer(1) inside containers like CustomMessageComponent so
    // RunGroup's own separator never stacks into a double blank row. Keep padded boxes intact.
    const firstChild = (this.component as { children?: Component[] }).children?.[0];
    if (
      firstChild?.constructor?.name === "Spacer" &&
      lines.length > 0 &&
      !stripAnsi(lines[0]).trim() &&
      !/\x1b\[(?:4[0-9]|10[0-9]|48;)/.test(lines[0])
    ) {
      return lines.slice(1);
    }
    return lines;
  }
  invalidate(): void { this.component.invalidate(); }
  detach(): void { this.restore(); }
}
