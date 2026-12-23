import type { AssistantMessageComponent, ToolExecutionComponent } from "@earendil-works/pi-coding-agent";
import { Container, type Component, type TuiMouseEvent, truncateToWidth } from "@earendil-works/pi-tui";
import { AuxiliaryRunChild, CommentaryRunChild, ToolRunChild, type RunChild } from "./run-child.js";
import { autoLayer, cascadeAll, createRunView, inheritedToolExpansion, setLayer, settleRun, type RunViewState } from "./run-view.js";
import { RunModel, statusWord, type RunOutcome, type RunPhase, type RunUsage } from "./run-model.js";
import { statusParts, type RunStatus, type RunTokens, type StatusErrorRange } from "./run-status.js";
import { fitLine, type RecordedTiming, type RunTheme, type ThemeSource } from "./run-style.js";
import type { GroupToolPresentation } from "./tool-display.js";

export interface RunMetadata extends RecordedTiming {
  index: number;
  live?: boolean;
  /** Normalized request phase for Working/Waiting status (execution facts only). */
  phase?: Exclude<RunPhase, "done">;
  /** Request boundary timestamp, separate from the first observed member time. */
  displayTime?: number;
  /** Request-level result (architecture v3 §3.1). Tool failures never set this. */
  outcome?: RunOutcome;
  /** Summed over this run's assistant messages; absent until the run has usage. */
  tokens?: RunTokens;
  /** Latest task board from this Run's own TaskCreate/TaskUpdate results (Gate 1: row 2 `tasks X/Y`). */
  tasks?: { done: number; total: number };
}
export interface ChildRows { child: RunChild; start: number; height: number; width: number }
interface CachedChild {
  width: number; revision: number; theme: RunTheme; lines: readonly string[];
  frameWidth?: number; framedLines?: string[];
}

/** Row-2 token figures from the model's usage. Unknown stays absent; cache read and write stay separate. */
function modelTokens(usage: RunUsage): RunTokens | undefined {
  const known = [usage.input, usage.cacheRead, usage.cacheWrite, usage.output].some((v) => v !== undefined);
  if (!known) return undefined;
  const input = usage.input ?? 0, cache = usage.cacheRead ?? 0, output = usage.output ?? 0;
  if (input + cache + output + (usage.cacheWrite ?? 0) === 0) return undefined;
  // A zero write is not a figure worth a segment (Gate 1: absent values are omitted, never shown as 0).
  return { input, cache, output, cacheWrite: usage.cacheWrite && usage.cacheWrite > 0 ? usage.cacheWrite : undefined };
}

/** Native or custom summary boxes with background padding inside a Run frame. */
function isBoxedRow(component: Component): boolean {
  const cName = component.constructor?.name;
  if (
    cName === "CompactionSummaryMessageComponent" ||
    cName === "BranchSummaryMessageComponent" ||
    cName === "CompactedHistoryNoticeComponent"
  ) {
    return true;
  }
  if (cName === "CustomMessageComponent") {
    const custom = (component as { customComponent?: Component }).customComponent;
    return custom ? isBoxedRow(custom) : true;
  }
  if (cName === "Box") {
    const padY = (component as { paddingY?: unknown }).paddingY;
    return typeof padY === "number" && padY > 0;
  }
  return false;
}

/** Ensure trailing background paint cannot bleed into RunGroup's symmetric right gutter. */
function closeBg(line: string): string {
  if (!/\x1b\[(?:4[0-9]|10[0-9]|48;)/.test(line)) return line;
  if (/\x1b\[(?:0|49)m$/.test(line)) return line;
  return line + "\x1b[49m";
}

/** Bounded frame, native mouse routing and independent two-layer state. */
export class RunGroup extends Container {
  readonly __visorRunGroup = true;
  readonly entries: RunChild[] = [];
  /** The single source of execution facts for this Run (architecture v3 §4). Expansion lives in `view`. */
  readonly model: RunModel;
  private cache = new WeakMap<RunChild, CachedChild>();
  private layout: ChildRows[] = [];
  private layoutWidth = 0;
  private parentMouseRows = new Set<number>();
  private errorHits: Array<{ row: number; startX: number; endX: number }> = [];
  /** Framed status block per arrow. Settled runs only; the key holds everything the block reads. */
  private blocks = new Map<string, { key: string; theme: RunTheme; lines: string[]; errorHits: Array<{ row: number; startX: number; endX: number }> }>();
  private cascadeKinds = new WeakMap<RunChild, string>();
  /** Architecture v3 §3 parent-layer state. The only source of truth for expansion. */
  private view: RunViewState;
  /** `/visor errors` view mode: show only failed tools. Not an expansion state. */
  errorFilter = false;
  private bodyPaused = false;
  constructor(metadata: RunMetadata, private readonly theme: ThemeSource, expanded = !!metadata.live, private readonly noticeLayout?: {
    spacers: Pick<WeakMap<Component, Component>, "get">;
    provisionalStatuses: Pick<WeakSet<Component>, "has">;
  }) {
    super();
    this.model = new RunModel(metadata.index);
    // A Run is live only when its caller says so. RunModel defaults to working, so a non-live Run must be
    // ended explicitly here; otherwise every historical Run would read "Working".
    if (!metadata.live) this.model.settle(metadata.outcome ?? "completed");
    this.applyFacts({ ...metadata, live: undefined });
    this.view = { ...createRunView(this.model.live), layer: expanded };
  }
  /** Run is active while its model says so. */
  private get runActive(): boolean { return this.model.live; }
  /** The frame keeps its frozen elapsed time while the Run remains open for a later tool. */
  get paused(): boolean { return this.bodyPaused; }
  pause(): boolean {
    if (this.bodyPaused || !this.model.live) return false;
    this.bodyPaused = true;
    return true;
  }
  /** Automatic layer change for a body start/tool resume; never counts as a user action. */
  applyAutoLayer(layer: boolean): void {
    this.view = autoLayer(this.view, layer);
  }
  /** A later real tool: restore the active prefix independently of expansion. */
  resume(): boolean {
    if (!this.bodyPaused) return false;
    this.bodyPaused = false;
    return true;
  }
  /** Write the facts a caller supplies into the model; the metadata copy only carries display-only fields. */
  private applyFacts(facts: Partial<RunMetadata>): void {
    // `live: true` reopens the request; `live: false` ends it with the outcome supplied (or completed).
    if (facts.live === true) { this.model.phase = facts.phase ?? "working"; this.model.outcome = undefined; }
    if (facts.live === false) this.model.settle(facts.outcome ?? this.model.outcome ?? "completed");
    else if (facts.phase !== undefined && this.model.live) this.model.phase = facts.phase;
    else if (facts.outcome !== undefined && !this.model.live) this.model.outcome = facts.outcome;
    else if (facts.outcome !== undefined) this.model.outcome = facts.outcome; // an outcome set while live is recorded, shown once settled
    if (facts.tokens !== undefined) {
      const t = facts.tokens;
      const u: RunUsage = { input: t.input, cacheRead: t.cache, cacheWrite: t.cacheWrite, output: t.output };
      this.model.usage = u;
    }
    if (facts.tasks !== undefined) this.model.tasks = facts.tasks;
    if (facts.durationMs !== undefined) this.model.durationMs = facts.durationMs;
    if (facts.timestamp !== undefined) this.model.startedAt = facts.timestamp;
    if (facts.displayTime !== undefined) this.model.requestStartedAt = facts.displayTime;
  }
  /** Display ordinal can change when the host inserts/removes historical AGY slots. */
  setDisplayIndex(index: number): void { this.model.index = index; }
  /** Parent layer, read by the view and by the mouse router. */
  get expanded(): boolean { return this.view.layer; }
  set expanded(value: boolean) { this.setLayerExpanded(value); }
  /** Records any interaction, including child clicks; not a parent-close preference. */
  get touched(): boolean { return this.view.touched; }
  set touched(value: boolean) { this.view = { ...this.view, touched: value }; }
  setMetadata(metadata: Partial<RunMetadata>): void {
    this.applyFacts(metadata);
  }
  markTouched(): void {
    if (!this.runActive) return;
    this.view = { ...this.view, touched: true };
  }
  /** Native Ctrl+O: both layers take one explicit value; tools added later inherit it. */
  setExpanded(expanded: boolean): void {
    this.errorFilter = false;
    this.view = cascadeAll(this.view, expanded);
    for (const child of this.entries) this.applyCascade(child);
  }
  private applyCascade(child: RunChild): void {
    const cascade = this.view.cascade;
    if (cascade === undefined) return;
    this.cascadeKinds.set(child, child.kind + (child instanceof CommentaryRunChild && child.thoughtLines.length ? ":thought" : ""));
    if (child instanceof ToolRunChild) child.setExpanded(cascade);
    else if (child instanceof CommentaryRunChild) {
      child.setGroupExpanded(cascade);
      if (child.kind === "row" && child.thoughtLines.length) {
        (child.component as unknown as { setExpanded?(value: boolean): void }).setExpanded?.(cascade);
      }
    }
  }
  openErrors(): void {
    if (this.counts.errors === 0) {
      this.setLayerExpanded(false);
      return;
    }
    this.errorFilter = true;
    this.view = setLayer(this.view, true);
    for (const child of this.entries) {
      if (child instanceof ToolRunChild && child.failed) {
        child.focusError();
      }
    }
  }
  /** Settle status without changing parent or child expansion. */
  settle(): void {
    if (this.view.settled) return;
    this.model.settle(this.model.outcome ?? "completed");
    this.view = settleRun(this.view);
  }
  /** Layer 1 only: preserve individual child states, unlike the later Ctrl+O cascade. */
  setLayerExpanded(expanded: boolean): void {
    this.errorFilter = false;
    this.view = setLayer(this.view, expanded);
  }
  addTool(component: ToolExecutionComponent, metadata?: GroupToolPresentation): ToolRunChild {
    const child = new ToolRunChild(component, metadata);
    this.entries.push(child);
    super.addChild(component);
    if (this.view.cascade !== undefined) child.setExpanded(inheritedToolExpansion(this.view));
    return child;
  }
  addCommentary(component: AssistantMessageComponent, timing?: RecordedTiming, before?: Component): CommentaryRunChild {
    const child = new CommentaryRunChild(component, this.theme, timing);
    const index = before ? this.entries.findIndex((entry) => entry.component === before) : -1;
    if (index < 0) {
      this.entries.push(child);
      super.addChild(component);
    } else {
      this.entries.splice(index, 0, child);
      this.children.splice(this.children.indexOf(before!), 0, component);
    }
    this.applyCascade(child);
    return child;
  }
  addRow(component: Component): AuxiliaryRunChild {
    const child = new AuxiliaryRunChild(component);
    this.entries.push(child);
    super.addChild(component);
    return child;
  }
  override removeChild(component: Component): void {
    const index = this.entries.findIndex((entry) => entry.component === component);
    if (index >= 0) {
      const child = this.entries.splice(index, 1)[0];
      this.cache.delete(child);
      if ("detach" in child) (child as RunChild & { detach(): void }).detach();
    }
    super.removeChild(component);
  }
  override clear(): void {
    for (const child of [...this.entries]) this.removeChild(child.component);
    super.clear();
  }
  override invalidate(): void {
    this.cache = new WeakMap();
    this.blocks.clear();
    super.invalidate();
  }
  /** Test seam: the task board this Run currently shows on row 2. */
  tasksForTest(): { done: number; total: number } | undefined { return this.model.tasks; }
  get counts(): { tools: number; notes: number; errors: number; completedTools: number } {
    const counts = { tools: 0, notes: 0, errors: 0, completedTools: 0 };
    for (const child of this.entries) {
      if (child.kind === "note") counts.notes++;
      else if (child.kind === "tool") {
        counts.tools++;
        if (child.failed) counts.errors++;
        if (child.settled && !child.stopped) counts.completedTools++;
      }
    }
    return counts;
  }
  get hasRunningTools(): boolean {
    return this.entries.some((child) => child.kind === "tool" && !child.settled && !child.stopped);
  }
  get childRows(): readonly ChildRows[] { return this.layout; }
  private renderChild(child: RunChild, width: number): readonly string[] {
    if (child.kind === "row" && this.noticeLayout?.provisionalStatuses.has(child.component)) {
      const pad = (child.component as { paddingX?: unknown }).paddingX;
      if (typeof pad === "number" && pad > 0 && Number.isSafeInteger(pad) && Number.isSafeInteger(width + 2 * pad)) {
        // Give the original Text its margins outside the Run's content width.
        // setPaddingX would invalidate ThemedText and can rebuild old text from the latest status message.
        const lines = child.render(width + 2 * pad);
        const margin = " ".repeat(pad);
        if (lines.every((line) => line.length >= 2 * pad && line.startsWith(margin) && line.endsWith(margin))) {
          return lines.map((line) => line.slice(pad, -pad));
        }
      }
    }
    return child.render(width);
  }
  private linesFor(child: RunChild, width: number, theme: RunTheme, frameWidth: number, frame: (line: string) => string): string[] {
    const kind = child.kind + (child instanceof CommentaryRunChild && child.thoughtLines.length ? ":thought" : "");
    if (this.view.cascade !== undefined && this.cascadeKinds.get(child) !== kind) this.applyCascade(child);
    let cached = this.cache.get(child);
    if (!(child.settled && cached?.width === width && cached.revision === child.revision && cached.theme === theme)) {
      if (cached && cached.theme !== theme) child.invalidate();
      const lines = this.renderChild(child, width);
      // Native renderers can invalidate while rendering: record the revision afterward.
      cached = { width, revision: child.revision, theme, lines };
      if (child.settled) this.cache.set(child, cached);
    }
    if (child.settled && cached.frameWidth === frameWidth && cached.framedLines) return cached.framedLines;
    const framedLines = cached.lines.map(frame);
    // Publish the framed lines only once the whole Run frame has rendered (see commitFrame), so a failure
    // later in the frame never leaves a half-published child cache behind.
    if (child.settled) this.pendingFrames.push({ entry: cached, frameWidth, framedLines });
    return framedLines; // live/partial and auxiliary output is never cached
  }
  /** Framed child lines staged during one render; committed together after the frame succeeds. */
  private pendingFrames: Array<{ entry: CachedChild; frameWidth: number; framedLines: string[] }> = [];
  private commitFrame(): void {
    for (const { entry, frameWidth, framedLines } of this.pendingFrames.splice(0)) {
      entry.frameWidth = frameWidth;
      entry.framedLines = framedLines;
    }
  }
  private discardFrame(): void { this.pendingFrames.length = 0; }
  override handleMouse(event: TuiMouseEvent): ReturnType<Container["handleMouse"]> {
    const handled = () => ({ handled: true as const, render: true, target: { component: this, originX: event.screenX - event.x, originY: event.screenY - event.y, width: event.width, height: event.height } });
    if (event.y < 0 || event.y >= event.height || event.x < 0 || event.x >= event.width) return undefined;
    if (this.layoutWidth !== event.width) this.render(event.width);
    const primary = event.type === "click" && event.button === "left";
    const row = this.expanded ? this.layout.find((entry) => event.y >= entry.start && event.y < entry.start + entry.height) : undefined;
    if (row) {
      if (event.x < 2 || event.x >= 2 + row.width) return undefined;
      const local = { ...event, x: event.x - 2, y: event.y - row.start, width: row.width, height: row.height };
      if (row.child instanceof ToolRunChild) {
        if (primary && row.child.presentation.errorFocus && row.child.presentation.errorTruncated) {
          row.child.touched = true;
          row.child.setExpanded(true);
          this.markTouched();
          return handled();
        }
        const before = (row.child.component as unknown as { expanded: boolean }).expanded;
        const result = row.child.handleMouse(local);
        const after = (row.child.component as unknown as { expanded: boolean }).expanded;
        if (before !== after) {
          row.child.touched = true;
          if (!after) {
            row.child.presentation.errorFocus = false;
            row.child.presentation.errorTruncated = false;
          }
          this.markTouched();
        }
        return result;
      }
      if (row.child instanceof CommentaryRunChild && primary) {
        const thought = row.child.thoughtLayout(row.width).find((entry) => local.y >= entry.start && local.y < entry.start + entry.height);
        if (thought) { thought.component.setExpanded(!thought.component.expanded); this.markTouched(); return handled(); }
        if (row.child.kind === "note") { row.child.setGroupExpanded(!row.child.expanded); this.markTouched(); return handled(); }
      }
      return undefined; // auxiliary rows are not group/child toggle targets
    }
    if (!primary || !this.parentMouseRows.has(event.y)) return undefined;
    const hitError = this.counts.errors > 0 && this.errorHits.some((hit) => hit.row === event.y && event.x >= hit.startX && event.x < hit.endX);
    this.markTouched();
    if (hitError) {
      if (this.expanded && this.errorFilter) this.setLayerExpanded(false);
      else this.openErrors();
      return handled();
    }
    this.setLayerExpanded(!this.expanded);
    return handled();
  }
  override render(width: number): string[] {
    this.discardFrame();
    try {
      const lines = this.renderFrame(width);
      this.commitFrame();
      return lines;
    } catch (error) {
      this.discardFrame();
      throw error;
    }
  }
  private renderFrame(width: number): string[] {
    this.layout = [];
    this.parentMouseRows.clear();
    this.errorHits = [];
    this.layoutWidth = width;
    const counts = this.counts;
    if (!counts.tools) return []; // P1: never an empty or commentary-only frame.
    if (this.errorFilter && !counts.errors) this.errorFilter = false;
    const t = this.theme();
    const w = Math.max(1, Math.floor(width));
    const INDENT = 2;
    const RIGHT_PAD = 2;
    const rightPad = w > INDENT + RIGHT_PAD ? RIGHT_PAD : 0;
    const innerWidth = Math.max(1, w - INDENT - rightPad);
    // Keep a two-column left gutter and matching right margin for all frame content.
    // The expanded guide replaces only column zero, without changing child caches or hit geometry.
    const bar = (line: string) => " ".repeat(INDENT) + fitLine(line, innerWidth) + " ".repeat(Math.max(0, w - INDENT - innerWidth));
    const endBar = bar;
    // Every fact on row 1 and row 2 comes from the model. Status words follow run-model's `statusWord` (request
    // outcome only: a failed tool never makes the whole Run "Failed").
    const live = this.model.live;
    const label = statusWord(this.model);
    const running = live ? this.entries.filter((child) => child.kind === "tool" && !child.settled && !child.stopped).length : 0;
    const dot: RunStatus["dot"] = live && !this.paused && this.model.phase === "working" ? "text" : "dim";
    const tokens = modelTokens(this.model.usage);
    const state: RunStatus = {
      index: this.model.index, label, dot, durationMs: this.model.durationMs,
      tools: counts.tools, running, notes: counts.notes, errors: counts.errors,
      tasks: this.model.tasks, tokens,
    };
    const status = label;
    // A settled run's block is reused until something it reads changes; live runs always rebuild.
    const settled = !live;
    const key = settled ? [state.index, status, dot, state.durationMs, state.tools, state.running, state.notes, state.errors,
      JSON.stringify(state.tasks), tokens?.input, tokens?.cache, tokens?.output, tokens?.cacheWrite, w, innerWidth].join("|") : "";
    const buildBlock = (arrow: string) => {
      const cached = settled ? this.blocks.get(arrow) : undefined;
      if (cached && cached.key === key && cached.theme === t) return cached;
      const parts = statusParts(t, state, Math.max(1, w - rightPad), innerWidth);
      const firstLines = parts.first(arrow).map((line) => fitLine(line, w));
      const restLines = parts.rest.map((line) => bar(line));
      const lines = [...firstLines, ...restLines];
      const errorHits = w < 3 ? [] : parts.errorRanges
        .map((range: StatusErrorRange) => ({
          row: range.row,
          startX: Math.min(w, range.startX),
          endX: Math.min(w, range.endX),
        }))
        .filter((hit) => hit.endX > hit.startX);
      const result = { key, theme: t, lines, errorHits };
      if (settled) this.blocks.set(arrow, result);
      return result;
    };
    const headerBlock = buildBlock(this.expanded ? "▾" : "▸");
    const lines = [...headerBlock.lines];
    this.errorHits = headerBlock.errorHits;
    for (let row = 0; row < lines.length; row++) this.parentMouseRows.add(row);
    if (this.expanded) {
      let previousCompact: boolean | undefined;
      let lastWasBoxed = false;
      const visibleEntries = this.errorFilter
        ? this.entries.filter((child) => child instanceof ToolRunChild && child.failed)
        : this.entries;
      for (const [index, child] of visibleEntries.entries()) {
        const notice = this.noticeLayout?.spacers.get(child.component);
        if (notice && visibleEntries[index + 1]?.component === notice) continue;
        // Pi adds standalone Spacer(1) rows before compaction/branch summary boxes; RunGroup
        // already inserts one blank separator row around non-tool rows. Keep unpaired spacers intact.
        const nextChild = visibleEntries[index + 1];
        const nextIsSummaryBox = nextChild?.kind === "row" && isBoxedRow(nextChild.component);
        if (
          child.kind === "row" &&
          child.component.constructor?.name === "Spacer" &&
          (child.component as { lines?: unknown }).lines === 1 &&
          nextIsSummaryBox
        ) continue;
        const boxed = child.kind === "row" && isBoxedRow(child.component);
        const childBar = boxed ? (line: string) => bar(closeBg(line)) : bar;
        const childLines = this.linesFor(child, innerWidth, t, w, childBar);
        if (!childLines.length) continue;
        const compact = child.kind === "tool" || (child instanceof CommentaryRunChild && child.kind === "row" && child.thoughtLines.length > 0);
        if (previousCompact !== undefined ? (!previousCompact || !compact) : boxed) lines.push(bar(""));
        this.layout.push({ child, start: lines.length, height: childLines.length, width: innerWidth });
        // Child renderers own wrapping/background; linesFor reuses only settled frames.
        lines.push(...childLines);
        previousCompact = compact;
        lastWasBoxed = boxed;
      }
      if (lastWasBoxed) lines.push(bar(""));
      this.parentMouseRows.add(lines.length);
      const footerLabel = this.errorFilter ? "Collapse (errors only)" : "Collapse";
      const collapse = `${t.fg("accent", "▴")} ${t.fg("muted", footerLabel)}`;
      lines.push(fitLine(truncateToWidth(collapse, Math.max(1, w - rightPad), "…"), w));
      // Gate 2 revision: a continuous guide connects the aligned header/footer arrows.
      // Replace only the first gutter space; native output, row counts and mouse coordinates stay untouched.
      const guide = t.fg("borderMuted", "│");
      for (let row = 1; row < lines.length - 1; row++) lines[row] = guide + lines[row].slice(1);
    }
    return w < 3 ? lines.map((line) => fitLine(line, w)) : lines;
  }
}
