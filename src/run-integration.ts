import { CustomEditor, InteractiveMode, ToolExecutionComponent, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, Text, visibleWidth, type Component } from "@earendil-works/pi-tui";
import { RunGroup } from "./run-group.js";
import { StatusGroup, isLongStatusMessage, type NoticeKind } from "./status-group.js";
import { ThoughtGroup, extractThoughtLines } from "./thought-group.js";
import { ThoughtGrouping } from "./thought-grouping.js";
import { TopLevelSpacing, agySlot } from "./top-level-spacing.js";
import { CommentaryRunChild, ToolRunChild } from "./run-child.js";
import { AgyProse } from "./agy-prose.js";
import type { RunTokens } from "./run-status.js";
import { type RecordedTiming, type ThemeSource } from "./run-style.js";
import { formatDurSettled, formatTime } from "./format.js";
import { FOOTER_TYPE, TurnFooterStore, footerKey, type FooterFence, type StoredFooter } from "./turn-footer.js";
import { hasToolCall, messageIdentity, taskBoardOf, usageOf, validTime } from "./pi-adapter.js";
import { AgyAdapter, type AgyEventBus, type AgyHost, type DecodedEntry, type RequestSnapshot } from "./agy-adapter.js";
import { StatusController } from "./status.js";
import { TurnBar } from "./turn-bar.js";
import { type ActivitySnapshot } from "./request-lifecycle.js";

export interface TranscriptContainer {
  children: Component[];
  addChild(component: Component): void;
  removeChild(component: Component): void;
  clear(): void;
  render(width: number): readonly string[];
}
export interface TranscriptMessage {
  role: string;
  api?: string;
  timestamp?: number;
  stopReason?: string;
  usage?: { input?: number; output?: number; cacheRead?: number };
  toolCallId?: string;
  content?: string | Array<{ type: string; id?: string; text?: string }>;
}
interface ToolTime { assistant?: number; result?: number; resultSeen?: boolean; stopped?: boolean }

// The 1.6 host also emits this shape for an ordinary hook exception.
// It is a candidate only; live handling must corroborate it with the run signal.
function isAbortShapedResult(result: unknown): boolean {
  if (!result || typeof result !== "object" || !("isError" in result) || result.isError !== true ||
      ("durationMs" in result && result.durationMs !== undefined) ||
      !("details" in result) || !result.details || typeof result.details !== "object" ||
      Array.isArray(result.details) || Object.keys(result.details).length !== 0 ||
      !("content" in result) || !Array.isArray(result.content) || result.content.length !== 1) return false;
  const block: unknown = result.content[0];
  return !!block && typeof block === "object" && "type" in block && block.type === "text" &&
    "text" in block && block.text === "Operation aborted";
}
export interface FrameRecord {
  group: RunGroup;
  first?: number;
  last?: number;
  /** Monotonic start of the current executing interval (reset on every resume). */
  startWall?: number;
  /** A Pi component mount is a candidate only with a confirmed same-activity response. */
  firstClockCandidate?: number;
  firstClockStart?: number;
  live: boolean;
  acceptsRows: boolean;
  hasFirst: boolean;
  /** Phase B: display milliseconds accumulated before the current interval (paused body text). */
  baseMs: number;
  /** True while body text paused the Run; a later real tool resumes it. */
  paused: boolean;
  /** AGY v2: contentIndex of prose preceding this segmented frame; earlier queued prose must not fold it. */
  afterContentIndex?: number;
}
/** Same rule as pi-adapter's validTime (finite and positive). Kept under the short name the file uses throughout. */
const valid = validTime;
export const name = (component: object) => component.constructor.name;
/** Public structural fact: some visible text block is positioned after a toolCall block in the same message. */
export function textAfterToolCall(message: TranscriptMessage | undefined): boolean {
  if (!Array.isArray(message?.content)) return false;
  let tool = false;
  for (const block of message.content) {
    if (block?.type === "toolCall") tool = true;
    else if (tool && block?.type === "text" && typeof block.text === "string" && !!block.text.trim()) return true;
  }
  return false;
}
const asAssistant = (c: Component) => c as unknown as import("@earendil-works/pi-coding-agent").AssistantMessageComponent;
const asTool = (c: Component) => c as unknown as import("@earendil-works/pi-coding-agent").ToolExecutionComponent;
export const key = Symbol.for("pi.visor.run-integration.instance.v1");

export type Mutable = Record<string | symbol, any>;
function hasVisibleText(message: TranscriptMessage | undefined): boolean {
  return Array.isArray(message?.content) && message.content.some((b) => b?.type === "text" && typeof b.text === "string" && !!b.text.trim());
}
function isTerminalNoticeMessage(message: TranscriptMessage | undefined): boolean {
  return message?.stopReason === "error" || message?.stopReason === "aborted";
}
export function replace(target: Mutable, property: string | symbol, value: unknown): () => void {
  const descriptor = Object.getOwnPropertyDescriptor(target, property);
  Object.defineProperty(target, property, { value, configurable: true, writable: true });
  return () => { if (descriptor) Object.defineProperty(target, property, descriptor); else delete target[property]; };
}

export interface ExternalToolEvent {
  toolCallId: string;
  toolName: string;
  args?: Record<string, unknown>;
  status: "in_progress" | "pending" | "completed" | "failed" | "cancelled" | "interrupted";
  outputText?: string;
  outputTruncated?: boolean;
  exitCode?: number;
  isError?: boolean;
  durationMs?: number;
  timestamp?: number;
  argsSummary?: string;
}


/** Pure membership seam, also used by replay against an ordinary fake Container. */
export class TranscriptGrouping {
  readonly frames: FrameRecord[] = [];
  readonly cycleFrames = new Set<FrameRecord>();
  active = true;
  live = false;
  rebuilding = 0;
  message?: TranscriptMessage;
  current?: FrameRecord;
  private readonly noticeLayout = {
    spacers: new WeakMap<Component, Component>(),
    provisionalStatuses: new WeakSet<Component>(),
  };
  private owners = new WeakMap<object, FrameRecord>();
  private notes = new WeakMap<object, { view: CommentaryRunChild; start?: number }>();
  private readonly thoughts: ThoughtGrouping;
  private readonly statusGroups: StatusGroup[] = [];
  private readonly spacing = new TopLevelSpacing();
  private bypassGroupAdd = 0;
  private activityId?: number;
  private lastActivityMessage?: TranscriptMessage;
  private footerUndo = new Map<string, () => void>();
  private footerMessages = new Map<TranscriptMessage, Component>();
  private footerComponents = new Map<string, Component>();
  private visibleFooterTargets?: Set<string>;
  private pendingBoundaryMessage?: TranscriptMessage;
  private activityBoundaryMessage?: TranscriptMessage;
  /**
   * B2: assistant components still flat in the current live turn. A later real tool proves the earlier text was
   * Commentary, so it moves into that Run; the newest text (the eventual final answer) never does. A message that
   * mixes text and toolCall cannot be split reliably, so it stays visible and only its tool blocks join the Run.
   */
  private bodySegments = new WeakMap<Component, Set<number>>();
  private bodyTurn = 0;
  private agyTurn = new Map<string, { turn: number; boundary: string | null; before?: Component; frame?: FrameRecord; segments?: Map<number, FrameRecord> }>();
  private agyProse = new AgyProse();
  private seenExternalCalls = new Set<string>();
  /** Time of the user message that opened the current request (for the end summary's duration). */
  private userStartedAt?: number;
  private rebuildMessageMeta?: ReadonlyMap<TranscriptMessage, { id: string }>;
  private clockUndo: Array<() => void> = [];
  private tools = new Map<string, { component: Component; view: ToolRunChild; frame: FrameRecord }>();
  private times = new Map<string, ToolTime>();
  private piToolWaits = new Map<string, { since?: number }>();
  private counted = new WeakSet<object>();
  private original: Pick<TranscriptContainer, "addChild" | "removeChild" | "clear" | "render">;
  private undo: Array<() => void> = [];
  private componentUndo: Array<() => void> = [];
  private toolUndo = new WeakMap<object, () => void>();
  private externalTools = new Map<string, { component: Component; startedAt: number; ended: boolean }>();
  private agyRequestTools = new Map<string, Set<string>>();
  private agyRequestOutcomes = new Map<string, RequestSnapshot["outcome"]>();
  private pendingExternalIds = new Set<string>();
  private liveExternalActive = false;
  private pendingCollapseFrames = new Set<FrameRecord>();
  /** requestIds whose tools this controller has mounted live; a persisted entry with one is a duplicate. */
  private mountedRequests = new Set<string>();
  private warned = false;
  constructor(
    readonly chat: TranscriptContainer,
    private readonly theme: ThemeSource,
    private readonly notice: (message: string) => void,
    private readonly now = Date.now,
    private readonly createExternalTool: (toolName: string, toolCallId: string, args: Record<string, unknown>) => Component = (toolName, toolCallId, args) =>
      new ToolExecutionComponent(toolName, toolCallId, args, {}, undefined, { requestRender() {} } as never, process.cwd()),
    readonly footerStore?: TurnFooterStore,
    private readonly outputPad: () => number = () => 0,
  ) {
    this.original = { addChild: chat.addChild, removeChild: chat.removeChild, clear: chat.clear, render: chat.render };
    this.thoughts = new ThoughtGrouping(
      {
        get children() { return chat.children; },
        addDirect: (component) => this.original.addChild.call(this.chat, component),
        rawRemove: (component) => this.rawRemove(component),
      },
      this.theme,
    );
  }
  install(): boolean {
    try {
      if (!Array.isArray(this.chat.children) || Object.values(this.original).some((method) => typeof method !== "function")) throw new Error("chat container contract unavailable");
      this.undo.push(replace(this.chat as unknown as Mutable, "addChild", (component: Component) => this.guard(() => this.add(component), () => { if (!this.chat.children.includes(component)) this.original.addChild.call(this.chat, component); })));
      this.undo.push(replace(this.chat as unknown as Mutable, "removeChild", (component: Component) => this.remove(component)));
      this.undo.push(replace(this.chat as unknown as Mutable, "clear", () => this.reset()));
      this.undo.push(replace(this.chat as unknown as Mutable, "render", (width: number) => {
        this.refreshLive();
        this.spacing.sync(this.chat.children);
        return this.original.render.call(this.chat, width);
      }));
      return true;
    } catch (error) { this.fail(error); return false; }
  }
  private guard(action: () => void, fallback: () => void): void {
    if (!this.active) { fallback(); return; }
    try { action(); }
    catch (error) { this.fail(error); fallback(); }
  }
  private rawRemove(component: Component): void {
    const index = this.chat.children.indexOf(component);
    if (index >= 0) Array.prototype.splice.call(this.chat.children, index, 1);
  }
  private add(component: Component): void {
    const kind = name(component);
    if (kind === "UserMessageComponent" || kind === "SkillInvocationMessageComponent") {
      this.boundary();
      if (!this.rebuilding) for (const owner of this.agyTurn.values()) {
        if (owner.turn !== this.bodyTurn) owner.before ??= component;
      }
      if (kind === "UserMessageComponent" && this.message?.role === "user") this.attachUserClock(component, this.message);
      this.original.addChild.call(this.chat, component);
      return;
    }
    if (kind === "AssistantMessageComponent") {
      this.collapsePendingStatuses();
      const m = (component as unknown as { lastMessage?: TranscriptMessage }).lastMessage ?? this.message;
      if (m) this.footerMessages.set(m, component);
      if (this.live && !this.rebuilding) this.bodySegments.set(component, new Set());
      if (hasVisibleText(m) || isTerminalNoticeMessage(m)) {
        // Commentary and terminal error/abort notices stay outside tool/thought groups.
        this.thoughts.closePending(this.live && !this.rebuilding);
        if (hasVisibleText(m) && this.current) this.closeCurrentSegmentForBody();
        this.original.addChild.call(this.chat, component);
        return;
      }
      // Thinking-only / tool-only assistant messages (no visible text) stay inside an active tool group
      // so consecutive tools are never split by a thought line.
      if (this.current?.acceptsRows) {
        const view = this.current.group.addCommentary(asAssistant(component), { timestamp: valid(m?.timestamp) });
        this.notes.set(component, { view, start: this.current.live ? this.now() : undefined });
        this.owners.set(component, this.current);
        return;
      }
      this.thoughts.record(component, valid(m?.timestamp));
      return;
    }
    if (kind === "ToolExecutionComponent") {
      this.collapsePendingStatuses();
      const id = String((component as unknown as { toolCallId: string }).toolCallId);
      if (this.live && !this.rebuilding && this.tools.has(id)) return;
      const frame = this.ensureFrame();
      if (!frame) return;
      if (this.live && !this.rebuilding) {
        if (!frame.live) {
          frame.live = true;
          frame.group.setMetadata({ live: true });
          this.cycleFrames.add(frame);
        }
      }
      this.startFrameForTool(frame);
      if (this.live && !this.rebuilding) frame.group.applyAutoLayer(true);
      const time = this.times.get(id);
      if (this.rebuilding) this.observeTime(frame, time?.assistant);
      const piWait = this.live && !this.rebuilding && (component as unknown as { executionStarted?: boolean }).executionStarted === false
        ? this.piToolWaits.get(id) : undefined;
      const metadata = this.rebuilding ? { timing: this.derived(time), stopped: time?.stopped } : piWait ? { piWait } : undefined;
      const view = frame.group.addTool(asTool(component), metadata);
      this.owners.set(component, frame);
      this.tools.set(id, { component, view, frame });
      if (this.rebuilding) view.setExpanded(false);
      this.observeTool(component, id);
      return;
    }
    if (kind === "CustomMessageComponent") {
      this.collapsePendingStatuses();
      this.thoughts.closePending(this.live && !this.rebuilding);
      if (this.current) this.closeCurrentSegmentForBody();
      this.original.addChild.call(this.chat, component);
      return;
    }
    if (this.bypassGroupAdd === 0 && this.current?.acceptsRows) {
      this.current.group.addRow(component);
      this.owners.set(component, this.current);
    } else {
      this.original.addChild.call(this.chat, component);
    }
  }
  runAtTopLevel<T>(call: () => T): T {
    this.bypassGroupAdd++;
    try { return call(); }
    finally { this.bypassGroupAdd--; }
  }
  aroundNativeNotice<T>(call: () => T, paddingX: number, status?: () => readonly unknown[], statusGroup?: RunGroup): T {
    const current = this.current;
    const frame = statusGroup ? this.frames.find((item) => item.group === statusGroup) : current;
    const group = frame?.group;
    if (this.rebuilding || !group || (statusGroup ? group !== statusGroup : !current?.acceptsRows)) return call();
    const children = group.children;
    const before = children.slice();
    const result = call();
    if (this.rebuilding || this.current !== current ||
        (statusGroup ? this.logicalTail() !== statusGroup : !current?.acceptsRows) ||
        children !== group.children || children.length !== before.length + 2 ||
        !before.every((child, i) => children[i] === child)) return result;
    const [spacer, notice] = children.slice(before.length);
    if (!this.frames.includes(frame!) || this.owners.get(spacer) !== frame || this.owners.get(notice) !== frame) return result;
    if (status) {
      const [lastSpacer, lastText] = status();
      if (lastSpacer !== spacer || lastText !== notice) return result;
    }
    // CLI and extension TUI classes may differ in identity. Check the shape after
    // verifying the synchronous call's exact append and ownership above.
    const prototype = Object.getPrototypeOf(notice);
    const text = notice as unknown as { build?: unknown; paddingX?: number; paddingY?: number };
    if (Object.getPrototypeOf(spacer)?.constructor?.name === "Spacer" && (spacer as unknown as { lines: number }).lines === 1 &&
        prototype?.constructor?.name === "ThemedText" && Object.getPrototypeOf(prototype)?.constructor?.name === "Text" &&
        typeof text.build === "function" && text.paddingX === paddingX && text.paddingY === 0) {
      this.noticeLayout.spacers.set(spacer, notice);
    }
    return result;
  }
  private derived(time?: ToolTime): RecordedTiming {
    // E8 rev10: message times do not persist actual execution start/end, and
    // parallel batches persist results at batch end. Never infer tool duration.
    return { timestamp: time?.result };
  }
  private observeTool(component: Component, id: string): void {
    const target = component as unknown as Mutable;
    const original = target.updateResult;
    const restore = replace(target, "updateResult", (...args: unknown[]) => {
      if (args[1] !== true && this.tools.get(id)?.component === component) this.endPiToolWait(id);
      const result = original.apply(component, args);
      if (args[1] !== true) {
        const tool = this.tools.get(id);
        const time = this.times.get(id);
        if (tool) {
          if (this.rebuilding && time?.resultSeen) this.observeTime(tool.frame, time.result);
          if (this.live && !this.rebuilding) {
            if (this.pendingCollapseFrames.has(tool.frame) && this.tryAutoCollapse(tool.frame)) {
              this.freezeGroupIfIdle(tool.frame);
              tool.frame.live = false;
              tool.frame.group.setMetadata({ live: false });
              this.cycleFrames.delete(tool.frame);
              this.pendingCollapseFrames.delete(tool.frame);
            }
          }
        }
      }
      return result;
    });
    this.componentUndo.push(restore);
    this.toolUndo.set(component, restore);
  }
  /** Completed facts and attachments survive new requests; only the activity identity is transient. */
  beginActivity(id: number): void {
    if (this.activityId === id) return;
    this.activityId = id;
    this.lastActivityMessage = undefined;
    this.activityBoundaryMessage = this.pendingBoundaryMessage;
    this.footerStore?.begin(id);
  }
  cancelActivity(): void {
    this.clearPiToolWaits();
    this.activityId = undefined; this.lastActivityMessage = undefined;
    this.activityBoundaryMessage = undefined; this.pendingBoundaryMessage = undefined;
    this.footerStore?.reset();
  }
  private clearActivitySummary(): void {
    for (const undo of this.footerUndo.values()) undo();
    this.footerUndo.clear();
    this.footerMessages.clear(); this.footerComponents.clear(); this.visibleFooterTargets = undefined;
  }
  bindFooterMessage(message: TranscriptMessage, entryId?: string): void {
    const component = this.footerMessages.get(message);
    if (component && entryId) this.footerComponents.set(entryId, component);
  }
  persistActivity(state: Readonly<ActivitySnapshot> | undefined, fence?: FooterFence): StoredFooter | undefined {
    if (!this.active || this.rebuilding || !state || state.endedAt === undefined || this.activityId !== state.id) return;
    return this.footerStore?.commit(state, this.activityBoundaryMessage, this.lastActivityMessage, fence);
  }
  completeActivity(state: Readonly<ActivitySnapshot> | undefined, fence?: FooterFence): void {
    const record = this.persistActivity(state, fence);
    if (record) this.mountFooter(record);
  }
  /** Replay at the metadata's actual position; live appends mount only after settled UI. */
  mountFooter(record: StoredFooter): void {
    const data = record.data; const key = footerKey(data);
    if (this.footerUndo.has(key) || !this.active) return;
    const entry = this.footerStore?.entry(data.target.entryId);
    if (!entry || this.rebuilding && !this.visibleFooterTargets?.has(entry.id)) return;
    const text = (data.outcome === "unknown" ? "Ended" : data.outcome[0].toUpperCase() + data.outcome.slice(1)) +
      (data.durationMs === undefined ? "" : ` · ${formatDurSettled(data.durationMs)}`);
    const candidate = this.footerComponents.get(entry.id) ?? this.footerMessages.get(entry.message as TranscriptMessage) ??
      this.nativeChildren().find((c) => (c as unknown as Mutable).messageId === entry.id || !!entry.message && (c as unknown as Mutable).lastMessage === entry.message);
    const render = (width: number) => {
      const value = candidate ? (candidate as unknown as Mutable).outputPad : undefined;
      const pad = typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : this.outputPad();
      return new Text(this.theme().fg("dim", text), Math.max(0, Math.floor(pad)), 0).render(width);
    };
    if (data.target.kind === "answer") {
      if (!candidate || !this.chat.children.includes(candidate) || this.owners.has(candidate)) return;
      const original = candidate.render;
      this.footerUndo.set(key, replace(candidate as unknown as Mutable, "render", (width: number) => [...original.call(candidate, width), ...render(width)]));
    } else {
      // Anchor is a persisted terminal entry (possibly the user), NOT a temporary UI component identity.
      const row: Component = { render, invalidate() {} };
      this.original.addChild.call(this.chat, row);
      this.footerUndo.set(key, () => this.rawRemove(row));
    }
  }
  private attachUserClock(component: Component, message: TranscriptMessage): void {
    const clockTime = (value: number | undefined) => {
      const time = valid(value);
      return time !== undefined && time <= 8.64e15 ? time : undefined;
    };
    let timestamp = clockTime(message.timestamp);
    if (timestamp === undefined) {
      const id = this.rebuilding ? this.rebuildMessageMeta?.get(message)?.id : undefined;
      const entry = id ? this.footerStore?.entry(id) : this.footerStore?.entryForMessage(message);
      if (entry?.type === "message" && entry.message?.role === "user") {
        // Session entries use ISO timestamps. Reject local-time and ambiguous date strings.
        const iso = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?(?:Z|[+-]\d\d:\d\d)$/;
        const persisted = typeof entry.timestamp === "string" && iso.test(entry.timestamp) ? Date.parse(entry.timestamp) : undefined;
        timestamp = clockTime(entry.message.timestamp) ?? clockTime(persisted);
      }
    }
    const time = formatTime(timestamp);
    if (!time) return;
    const original = component.render;
    this.clockUndo.push(replace(component as unknown as Mutable, "render", (width: number) => {
      const rows = original.call(component, width);
      const children = (component as unknown as Mutable).children;
      // Pi 1.5.2: one Markdown with native top/bottom padding. Check both the component and the full
      // row, allowing only the native OSC 133 opening marker and surrounding SGR before/after spaces.
      if (rows.length < 3 || children?.length !== 1 || name(children[0]) !== "Markdown" || children[0].paddingY !== 1) return rows;
      const blank = /^(\x1b\]133;A(?:\x07|\x1b\\)(?:\x1b\[[\d;:]*m)*)( +)((?:\x1b\[[\d;:]*m)*)$/.exec(rows[0]);
      if (!blank || blank[2].length !== width || width < time.length + 2) return rows;
      // Replace spaces within the original background envelope; all content rows and control bytes stay intact.
      return [blank[1] + blank[2].slice(time.length) + this.theme().fg("dim", time) + blank[3], ...rows.slice(1)];
    }));
  }
  private clearTurnClocks(): void {
    for (const undo of this.clockUndo.splice(0).reverse()) undo();
    this.userStartedAt = undefined;
    if (!this.rebuilding) this.rebuildMessageMeta = undefined;
  }
  private ejectAssistantWithBody(component: Component): void {
    if (this.thoughts.eject(component)) return;
    const frame = this.owners.get(component);
    if (frame) {
      frame.group.removeChild(component);
      this.owners.delete(component);
      this.notes.delete(component);
      const gIdx = this.chat.children.indexOf(frame.group);
      if (gIdx >= 0) Array.prototype.splice.call(this.chat.children, gIdx + 1, 0, component);
      else this.original.addChild.call(this.chat, component);
    }
  }
  private ensureFrame(excludeThought?: Component): FrameRecord {
    if (this.current) return this.current;
    // Retain boundary/member timing facts independently of the user-row clock presentation.
    const group = new RunGroup({ index: this.frames.length + 1, live: this.live && !this.rebuilding, displayTime: this.userStartedAt }, this.theme, undefined, this.noticeLayout);
    // Live Runs read the instance phase; a rebuild purely from history stays static.
    const frame: FrameRecord = { group, live: this.live && !this.rebuilding, acceptsRows: true, hasFirst: false, baseMs: 0, paused: false };
    this.frames.push(frame);
    if (frame.live) this.cycleFrames.add(frame);
    this.current = frame;
    const insertAt = this.thoughts.adoptInto((component, timestamp) => {
      const view = frame.group.addCommentary(asAssistant(component), { timestamp });
      this.notes.set(component, { view, start: frame.live ? this.now() : undefined });
      this.owners.set(component, frame);
    }, excludeThought);
    if (insertAt >= 0) Array.prototype.splice.call(this.chat.children, insertAt, 0, group);
    else this.original.addChild.call(this.chat, group);
    return frame;
  }
  /**
   * Close the current tool-group segment when visible prose arrives:
   * - If no tool is still running, freeze its clock, auto-collapse the group, and detach `current`.
   * - If tools are still executing in parallel, keep the group open until they finish.
   */
  private closeCurrentSegmentForBody(): void {
    const frame = this.current;
    if (!frame) return;
    if (frame.group.hasRunningTools) {
      frame.acceptsRows = false;
      this.pendingCollapseFrames.add(frame);
      return;
    }
    this.freezeGroupIfIdle(frame);
    if (this.live && !this.rebuilding && frame.group.counts.tools > 0) {
      frame.group.applyAutoLayer(false);
      frame.live = false;
      frame.group.setMetadata({ live: false });
      this.cycleFrames.delete(frame);
    }
    frame.acceptsRows = false;
    this.current = undefined;
  }
  private tryAutoCollapse(frame: FrameRecord): boolean {
    if (frame.group.counts.tools === 0 || frame.group.hasRunningTools) return false;
    frame.group.applyAutoLayer(false);
    return true;
  }
  private freezeGroupIfIdle(frame: FrameRecord): void {
    if (!frame.live || frame.paused) return;
    if (frame.group.counts.tools === 0 || frame.group.hasRunningTools) return;
    const frozen = this.elapsed(frame);
    if (frozen !== undefined) {
      frame.baseMs = frozen;
      frame.group.setMetadata({ durationMs: frozen });
    }
    frame.paused = true;
    frame.startWall = undefined;
  }
  private resumeGroupForTool(frame: FrameRecord): void {
    if (!frame.paused) return;
    frame.paused = false;
    frame.startWall = frame.firstClockStart ?? this.now();
    frame.baseMs = 0;
  }
  private observeTime(frame: FrameRecord, timestamp: number | undefined): void {
    const hadFirst = frame.hasFirst;
    if (!hadFirst) { frame.first = timestamp; frame.hasFirst = true; }
    frame.last = timestamp;
    if (!frame.live && frame.firstClockStart === undefined) frame.group.setMetadata({ timestamp: frame.first,
      durationMs: hadFirst && frame.first !== undefined && frame.last !== undefined && frame.last >= frame.first ? frame.last - frame.first : undefined });
    else frame.group.setMetadata({ timestamp: frame.first });
  }
  begin(): void {
    if (this.active) {
      this.live = true;
      this.clearPiToolWaits();
      this.cycleFrames.clear();
      this.pendingExternalIds.clear();
      this.liveExternalActive = false;
    }
  }
  collapsePendingStatuses(): void {
    for (const group of this.statusGroups) group.setAutoExpanded(false);
  }
  wrapLongStatus(message: string, spacer: Component | undefined, text: Component | undefined, kind: NoticeKind = "status"): StatusGroup | undefined {
    if (!this.active || this.rebuilding || !isLongStatusMessage(message) || !spacer || !text) return undefined;
    const children = this.chat.children;
    const textIdx = children.lastIndexOf(text);
    if (textIdx < 1 || children[textIdx - 1] !== spacer) return undefined;
    const group = new StatusGroup(message, [spacer, text], this.theme, true, kind);
    Array.prototype.splice.call(children, textIdx - 1, 2, group);
    this.statusGroups.push(group);
    return group;
  }
  boundary(): void {
    this.clearPiToolWaits();
    this.thoughts.closePending(this.live && !this.rebuilding);
    this.collapsePendingStatuses();
    if (this.current) {
      const prior = this.current;
      const wasLive = prior.live;
      prior.live = false;
      prior.acceptsRows = false;
      prior.group.setMetadata({ live: false, ...(wasLive ? { durationMs: this.elapsed(prior) } : {}) });
      if (this.live && !this.rebuilding) {
        // User interrupted / sent a follow-up prompt: collapse the prior tool group now,
        // or defer until its last in-flight tool finishes.
        if (!this.tryAutoCollapse(prior)) this.pendingCollapseFrames.add(prior);
      }
      this.cycleFrames.delete(prior);
    }
    this.current = undefined;
    this.bodySegments = new WeakMap();
    this.bodyTurn++;
    // A user boundary ends collection, not request identity: late updates still target these components.
    this.pendingExternalIds.clear();
    this.liveExternalActive = false;
  }
  /** Observe only live Pi assistant events, before the native host registers streamed tools. */
  observePiToolCalls(message: TranscriptMessage): void {
    if (!this.active || !this.live || this.rebuilding || message.role !== "assistant" || !message.api || message.api === "agy-native" ||
        message.stopReason === "aborted" || message.stopReason === "error" || !Array.isArray(message.content)) return;
    for (const block of message.content) {
      if (block?.type !== "toolCall" || typeof block.id !== "string" || !block.id.trim() || this.tools.has(block.id) || this.piToolWaits.has(block.id)) continue;
      this.piToolWaits.set(block.id, { since: this.now() });
    }
  }
  endPiToolWait(id: string): void {
    const wait = this.piToolWaits.get(id);
    if (!wait) return;
    wait.since = undefined;
    this.piToolWaits.delete(id);
  }
  private clearPiToolWaits(): void {
    for (const id of this.piToolWaits.keys()) this.endPiToolWait(id);
  }
  beforeMessage(message: TranscriptMessage): void {
    if (!this.active) return;
    this.message = message;
    if (message.role === "user") {
      this.boundary();
      if (!this.rebuilding) {
        this.pendingBoundaryMessage = message;
        if (this.activityId !== undefined) this.activityBoundaryMessage = message;
        this.lastActivityMessage = undefined;
      }
      this.userStartedAt = valid(message.timestamp);
    }
    this.indexTime(message);
    if (message.role === "toolResult" && message.toolCallId) {
      const tool = this.tools.get(message.toolCallId);
      if (tool) this.observeTime(tool.frame, valid(message.timestamp));
      // Gate 1 / implementation-plan §3.4: the Run's own task board, shown on its row 2 as `tasks X/Y`.
      // Only results of this Run's task tools count, and the latest board wins.
      if (tool) {
        const board = taskBoardOf(message as never);
        if (board) tool.frame.group.setMetadata({ tasks: board });
      }
    }
  }
  private indexTime(message: TranscriptMessage): void {
    if (message.role === "assistant" && Array.isArray(message.content)) {
      for (const call of message.content) if (call.type === "toolCall" && call.id) {
        const time = this.times.get(call.id) ?? {};
        time.assistant = valid(message.timestamp);
        time.stopped = message.stopReason === "aborted";
        this.times.set(call.id, time);
      }
    }
    if (message.role === "toolResult" && message.toolCallId) {
      const time = this.times.get(message.toolCallId) ?? {};
      time.result = valid(message.timestamp);
      time.resultSeen = true;
      this.times.set(message.toolCallId, time);
    }
  }
  endAssistant(component: Component | undefined, message: TranscriptMessage): void {
    if (!this.active) return;
    if (this.live && !this.rebuilding) {
      if (component) this.footerMessages.set(message, component);
      this.lastActivityMessage = message;
    }
    if (!component) return;
    const note = this.notes.get(component);
    if (note?.view) note.view.setMetadata({ timestamp: valid(message.timestamp), durationMs: note.start === undefined ? undefined : Math.max(0, this.now() - note.start) });
    if (isTerminalNoticeMessage(message) && extractThoughtLines(component).length === 0) {
      // Never swallow an error/aborted AssistantMessageComponent inside a group.
      this.ejectAssistantWithBody(component);
    } else if (!hasVisibleText(message) && extractThoughtLines(component).length === 0) {
      this.thoughts.pruneIfEmpty(component);
    }
    if (message.stopReason === "aborted" && this.current) this.current.group.setMetadata({ outcome: "cancelled" });
    else if (message.stopReason === "error" && this.current) this.current.group.setMetadata({ outcome: "failed" });
  }
  markLivePiAbort(id: string, component: Component | undefined): void {
    const tool = this.tools.get(id);
    if (!this.active || !this.live || this.rebuilding || !tool || tool.component !== component ||
        tool.view.settled || this.externalTools.has(id)) return;
    // Set before the native result renderer freezes its footer; this explicit
    // timing record suppresses the fallback execution clock for an undispatched call.
    tool.view.setMetadata({ stopped: true, timing: this.derived(this.times.get(id)) });
  }
  stopPending(components: Iterable<Component>): void {
    if (!this.active || !this.live || !this.current) return;
    // D12: an abort belongs only to the currently open user-boundary frame.
    this.current.group.setMetadata({ outcome: "cancelled" });
    for (const component of components) {
      const frame = this.owners.get(component);
      if (!frame || frame !== this.current) continue;
      const entry = frame.group.entries.find((child) => child.component === component);
      if (entry instanceof ToolRunChild && !entry.settled) {
        const id = (component as unknown as { toolCallId?: string }).toolCallId;
        if (id) this.endPiToolWait(id);
        entry.setMetadata({ stopped: true });
      }
      frame.group.setMetadata({ outcome: "cancelled" });
    }
  }
  finish(): void {
    if (!this.active) return;
    this.clearPiToolWaits();
    this.refreshLive();
    this.thoughts.closePending(true);
    this.collapsePendingStatuses();
    for (const frame of this.cycleFrames) {
      frame.live = false;
      frame.group.setMetadata({ live: false });
      if (frame.group.counts.tools > 0) frame.group.applyAutoLayer(false);
      frame.group.settle();
    }
    this.pendingExternalIds.clear();
    this.live = false;
  }
  pendingExternalCount(): number {
    return this.pendingExternalIds.size;
  }
  hasLiveExternalTools(): boolean {
    return this.liveExternalActive;
  }
  /** True when this controller already shows the given AGY request live (so its persisted copy is a duplicate). */
  hasMountedRequest(requestId: string): boolean {
    return this.mountedRequests.has(requestId);
  }
  /** Release a requestId once its single persisted copy has been suppressed (add on live mount, spend on suppression). */
  consumeMountedRequest(requestId: string): void {
    this.mountedRequests.delete(requestId);
  }
  pendingExternalComponents(): Component[] {
    const components: Component[] = [];
    for (const id of this.pendingExternalIds) {
      const entry = this.externalTools.get(id);
      if (entry) components.push(entry.component);
    }
    return components;
  }
  private ensureExternalFrame(anchorHint?: Component): FrameRecord {
    if (this.current) {
      if (this.live && !this.rebuilding && !this.current.live) {
        this.current.live = true;
        this.current.group.setMetadata({ live: true });
        this.cycleFrames.add(this.current);
      }
      return this.current;
    }
    const anchor = anchorHint && this.chat.children.includes(anchorHint) ? anchorHint : undefined;
    const frame = this.ensureFrame(anchor);
    if (anchor) {
      const anchorIndex = this.chat.children.indexOf(anchor);
      if (anchorIndex >= 0) {
        this.rawRemove(frame.group);
        Array.prototype.splice.call(this.chat.children, anchorIndex, 0, frame.group);
      }
    }
    return frame;
  }
  /** Stream live external agent tool calls (e.g. AGY ACP tools) into a standard Visor RunGroup. */
  upsertExternalTool(event: ExternalToolEvent, anchorHint?: Component, options: { force?: boolean; requestId?: string; noDurationFallback?: boolean; allowOpen?: boolean; frameHint?: () => FrameRecord } = {}): boolean {
    if (!this.active || this.rebuilding || !event?.toolCallId || (!this.live && !options.force)) return false;
    if (options.requestId) this.mountedRequests.add(options.requestId);
    const args = event.args && Object.keys(event.args).length > 0
      ? event.args
      : event.argsSummary
        ? { summary: event.argsSummary }
        : {};
    let record = this.externalTools.get(event.toolCallId);
    const callKey = JSON.stringify([options.requestId, event.toolCallId]);
    const firstObservation = !this.seenExternalCalls.has(callKey);
    // Prepare the native component before creating a Run: a factory/initialization failure must not leave
    // an untracked empty frame that AGY rollback cannot discover through its tool registrations.
    let prepared: Component | undefined;
    if (!record) {
      this.collapsePendingStatuses();
      prepared = this.createExternalTool(event.toolName, event.toolCallId, args);
      const mutable = prepared as unknown as Mutable;
      if (typeof mutable.setExpanded === "function") mutable.setExpanded(false);
      if (typeof mutable.markExecutionStarted === "function") mutable.markExecutionStarted();
    }
    const frame = (record ? this.tools.get(event.toolCallId)?.frame : undefined) ?? options.frameHint?.() ?? this.ensureExternalFrame(anchorHint);
    const opens = !record && frame === this.current && firstObservation && this.live && options.allowOpen !== false &&
      (event.status === "pending" || event.status === "in_progress");
    if (opens) {
      // For external tools, arrival of the first eligible actual call is the reliable later start.
      this.startFrameForTool(frame);
      this.resumeGroupForTool(frame);
      frame.group.applyAutoLayer(true);
    }
    if (this.live) this.liveExternalActive = true;
    if (!record) {
      const component = prepared!;
      const view = frame.group.addTool(asTool(component));
      this.owners.set(component, frame);
      this.tools.set(event.toolCallId, { component, view, frame });
      this.observeTool(component, event.toolCallId);
      const startedAt = valid(event.timestamp) ?? this.now();
      this.observeTime(frame, startedAt);
      record = { component, startedAt, ended: false };
      this.externalTools.set(event.toolCallId, record);
      this.seenExternalCalls.add(callKey);
      if (opens && options.requestId) this.syncAgyPlacement(options.requestId, anchorHint);
    } else if (event.args && Object.keys(event.args).length > 0) {
      const mutable = record.component as unknown as Mutable;
      if (typeof mutable.updateArgs === "function") mutable.updateArgs(event.args);
    }

    const settled = event.status === "completed" || event.status === "failed" || event.status === "cancelled" || event.status === "interrupted";
    const isError = Boolean(
      event.isError || event.status === "failed" || (typeof event.exitCode === "number" && event.exitCode !== 0),
    );
    const mutable = record.component as unknown as Mutable;
    if (!settled) {
      this.pendingExternalIds.add(event.toolCallId);
      if (typeof event.outputText === "string" && event.outputText.length > 0 && typeof mutable.updateResult === "function") {
        mutable.updateResult({ content: [{ type: "text", text: event.outputText }], details: undefined, isError: false }, true);
      }
    } else {
      this.pendingExternalIds.delete(event.toolCallId);
      record.ended = true;
      const durationMs = typeof event.durationMs === "number" && Number.isFinite(event.durationMs)
        ? event.durationMs
        : options.noDurationFallback ? undefined : Math.max(0, this.now() - record.startedAt);
      const rawText = event.outputText ?? (typeof event.exitCode === "number" && event.exitCode !== 0 ? `Exited with code ${event.exitCode}` : "");
      const text = event.outputTruncated ? `${rawText}${rawText ? "\n" : ""}(output truncated)` : rawText;
      if (event.status === "cancelled" || event.status === "interrupted") this.tools.get(event.toolCallId)?.view.setMetadata({ stopped: true });
      if (typeof mutable.setArgsComplete === "function") mutable.setArgsComplete();
      if (typeof mutable.updateResult === "function") {
        mutable.updateResult({ content: text ? [{ type: "text", text }] : [], details: undefined, isError, durationMs }, false);
      }
    }
    return true;
  }
  /** Build persisted AGY tools off-tree. No live call registry, current Run, or inferred clock. */
  prepareAgyHistory(request: RequestSnapshot, index: number): FrameRecord {
    const group = new RunGroup({ index, live: false }, this.theme);
    try { this.updateAgyHistory(group, request); }
    catch (error) { group.clear(); throw error; }
    return { group, live: false, acceptsRows: false, hasFirst: false, baseMs: 0, paused: false };
  }
  /** Refresh historical facts on the original components; never run live or layer transitions. */
  updateAgyHistory(group: RunGroup, request: RequestSnapshot): void {
    if (!request.tools.length || request.outcome === "running") return;
    const existing = new Map(group.entries.flatMap((child) => child instanceof ToolRunChild
      ? [[(child.component as unknown as Mutable).toolCallId, child] as const] : []));
    for (const tool of request.tools) {
      const args = Object.keys(tool.args).length ? tool.args : tool.argsSummary ? { summary: tool.argsSummary } : {};
      const child = existing.get(tool.toolCallId);
      const component = child?.component ?? asTool(this.createExternalTool(tool.toolName, tool.toolCallId, args));
      if (child) component.updateArgs(args);
      else {
        component.setExpanded(false);
        component.markExecutionStarted();
      }
      component.setArgsComplete();
      const text = tool.outputText ?? (typeof tool.exitCode === "number" && tool.exitCode !== 0 ? `Exited with code ${tool.exitCode}` : "");
      const output = tool.outputTruncated ? `${text}${text ? "\n" : ""}(output truncated)` : text;
      component.updateResult({ content: output ? [{ type: "text", text: output }] : [], details: undefined,
        isError: tool.status === "failed" || (tool.exitCode !== undefined && tool.exitCode !== 0), durationMs: tool.durationMs }, false);
      const metadata = { stopped: tool.status === "cancelled" || tool.status === "interrupted" };
      if (child) child.setMetadata(metadata);
      else group.addTool(component, metadata);
      existing.delete(tool.toolCallId);
    }
    for (const child of existing.values()) group.removeChild(child.component);
    const observed = request.tools.find((tool) => valid(tool.observedStartAt) !== undefined)?.observedStartAt;
    group.setMetadata({ outcome: request.outcome, displayTime: request.startedAt, timestamp: observed });
  }
  renumberVisibleRuns(): void {
    let index = 0;
    for (const child of this.chat.children) if (child instanceof RunGroup && child.counts.tools) child.setDisplayIndex(++index);
  }
  /** A late first tool gets a readable old-turn frame, never `current`. */
  private mountLateFrame(before?: Component): FrameRecord {
    const group = new RunGroup({ index: this.frames.length + 1, live: false }, this.theme);
    const frame: FrameRecord = { group, live: false, acceptsRows: false, hasFirst: false, baseMs: 0, paused: false };
    this.frames.push(frame);
    const at = before ? this.chat.children.indexOf(before) : -1;
    if (at >= 0) Array.prototype.splice.call(this.chat.children, at, 0, group);
    else this.original.addChild.call(this.chat, group);
    return frame;
  }
  /** Mount or revise one canonical API v2 request snapshot grouped by tool `segment`. */
  applyAgyRequest(request: RequestSnapshot, anchorHint?: Component, liveUpdate = false, boundary?: string): boolean {
    if (!this.active || !request || !Array.isArray(request.tools)) return false;
    const boundaryId = request.boundaryEntryId;
    const owner = this.agyTurn.get(request.requestId) ?? { turn: this.bodyTurn, boundary: boundaryId, segments: new Map<number, FrameRecord>() };
    owner.segments ??= new Map<number, FrameRecord>();
    this.agyTurn.set(request.requestId, owner);
    const sameTurn = owner.turn === this.bodyTurn && (!liveUpdate || !boundary || !owner.boundary || owner.boundary === boundary);
    const previousOutcome = this.agyRequestOutcomes.get(request.requestId);
    const previous = this.agyRequestTools.get(request.requestId) ?? new Set<string>();
    const nextIds = new Set<string>();

    // Group tools by immutable segment index so each prose block stays outside between groups.
    const bySegment = new Map<number, RequestSnapshot["tools"][number][]>();
    for (const tool of [...request.tools].sort((a, b) => a.order - b.order)) {
      const seg = tool.segment;
      const bucket = bySegment.get(seg) ?? [];
      bucket.push(tool);
      bySegment.set(seg, bucket);
    }
    const orderedSegments = [...bySegment.keys()].sort((a, b) => a - b);

    for (const seg of orderedSegments) {
      const segTools = bySegment.get(seg)!;
      const segAfterContentIndex = Math.min(...segTools.map((tool) => tool.afterContentIndex));
      let segFrame = owner.segments.get(seg);
      if (segFrame && !this.frames.includes(segFrame)) segFrame = undefined;
      const isLatestLiveSegment = sameTurn && (orderedSegments.length === 1 || (liveUpdate && request.outcome === "running" && seg === orderedSegments.at(-1)));
      if (!segFrame && isLatestLiveSegment && orderedSegments.length > 1 && this.current) {
        this.current.acceptsRows = false;
        this.current = undefined;
      } else if (segFrame && isLatestLiveSegment && !this.current &&
          segTools.some((t) => !this.externalTools.has(t.toolCallId) && (t.status === "pending" || t.status === "in_progress"))) {
        this.current = segFrame;
        segFrame.live = true;
        this.cycleFrames.add(segFrame);
      }
      for (const tool of segTools) {
        nextIds.add(tool.toolCallId);
        const ok = this.upsertExternalTool({
          toolCallId: tool.toolCallId, toolName: tool.toolName, args: tool.args,
          status: tool.status, outputText: tool.outputText, outputTruncated: tool.outputTruncated, exitCode: tool.exitCode,
          durationMs: tool.durationMs, timestamp: tool.observedStartAt,
          argsSummary: tool.argsSummary, isError: tool.status === "failed" || (tool.exitCode !== undefined && tool.exitCode !== 0),
        }, anchorHint, {
          force: true, requestId: request.requestId, noDurationFallback: true,
          frameHint: segFrame
            ? () => segFrame!
            : isLatestLiveSegment
              ? undefined
              : () => segFrame ??= this.mountLateFrame(owner.before ?? anchorHint),
          allowOpen: liveUpdate && sameTurn && request.outcome === "running" && (previousOutcome === undefined || previousOutcome === "running"),
        });
        if (!ok) return false;
        segFrame ??= this.tools.get(tool.toolCallId)?.frame;
        if (segFrame) {
          segFrame.afterContentIndex = segAfterContentIndex;
          owner.segments.set(seg, segFrame);
        }
      }
      if (segFrame) {
        owner.frame ??= segFrame;
        const wasLive = segFrame.live;
        const phase = request.phase === "waiting_permission" ? "waiting_permission"
          : request.phase === "waiting_answer" ? "waiting_answer" : "working";
        const allSettled = segFrame.group.counts.tools > 0 && !segFrame.group.hasRunningTools;
        const isActiveLatest = request.outcome === "running" && isLatestLiveSegment && segFrame.acceptsRows && !this.pendingCollapseFrames.has(segFrame);
        segFrame.group.setMetadata({
          ...(request.startedAt !== undefined ? { displayTime: request.startedAt } : {}),
          ...(request.outcome === "running" && (!allSettled || isActiveLatest) ? { live: true, phase } : { live: false, outcome: request.outcome === "running" ? "completed" : request.outcome }),
        });
        if (!this.rebuilding && allSettled && segFrame.live && !isActiveLatest) {
          this.freezeGroupIfIdle(segFrame);
          segFrame.live = false;
          this.cycleFrames.delete(segFrame);
          if (seg < orderedSegments.at(-1)! && request.outcome === "running") {
            segFrame.group.applyAutoLayer(false);
          }
        }
        if (!this.rebuilding && previousOutcome === "running" && request.outcome !== "running" && request.outcome !== "unknown") {
          if (wasLive) {
            if (segFrame.live) segFrame.group.setMetadata({ durationMs: this.elapsed(segFrame) });
            segFrame.live = false;
            this.cycleFrames.delete(segFrame);
            if (segFrame.group.counts.tools > 0) segFrame.group.applyAutoLayer(false);
          }
          segFrame.group.settle();
        }
      }
    }
    for (const id of previous) if (!nextIds.has(id)) this.removeExternalTool(id);
    this.agyRequestTools.set(request.requestId, nextIds);
    this.agyRequestOutcomes.set(request.requestId, request.outcome);
    if (anchorHint) this.syncAgyPlacement(request.requestId, anchorHint, bySegment);
    return true;
  }
  private syncAgyPlacement(requestId: string, anchorHint?: Component, bySegment?: Map<number, RequestSnapshot["tools"][number][]>): void {
    const owner = this.agyTurn.get(requestId);
    if (!owner?.segments?.size || !anchorHint) return;
    const placements = [...owner.segments.entries()]
      .filter(([, frame]) => this.frames.includes(frame) && frame.group.entries.length > 0)
      .map(([segment, frame]) => {
        const tools = bySegment?.get(segment);
        const afterContentIndex = tools?.length
          ? Math.min(...tools.map((tool) => tool.afterContentIndex))
          : -1;
        return { segment, afterContentIndex, group: frame.group };
      });
    if (placements.length && bySegment) this.agyProse.sync(anchorHint, this.chat, requestId, placements);
  }
  clearAgyRequests(): void {
    this.agyProse.clear();
    for (const ids of this.agyRequestTools.values()) for (const id of ids) this.removeExternalTool(id);
    this.agyRequestTools.clear();
    this.agyRequestOutcomes.clear();
    this.mountedRequests.clear();
  }
  /** Drop one externally mounted tool; an emptied frame this mount created leaves no empty Run behind. */
  removeExternalTool(toolCallId: string): boolean {
    const record = this.externalTools.get(toolCallId);
    const tool = this.tools.get(toolCallId);
    if (!record || !tool) return false;
    const frame = tool.frame;
    this.remove(record.component);
    this.externalTools.delete(toolCallId);
    this.pendingExternalIds.delete(toolCallId);
    if (!frame.group.entries.length) {
      const index = this.frames.indexOf(frame);
      if (index >= 0) this.frames.splice(index, 1);
      this.cycleFrames.delete(frame);
      this.rawRemove(frame.group);
      if (this.current === frame) this.current = undefined;
    }
    return true;
  }
  /**
   * Add one assistant message's usage to the run it ends in, once. Live messages and rebuilt
   * history reach this through different seams, so the message object itself is the guard.
   */
  /**
   * Add one assistant message's usage to the Run it ends in, once. The figure is folded by RunModel, which
   * keeps unknown fields absent and de-duplicates by message identity (live and rebuilt paths agree).
   */
  addUsage(message: TranscriptMessage): void {
    const frame = this.current;
    if (!this.active || !frame) return;
    const usage = usageOf(message);
    if (!usage) return;
    if (frame.group.model.addUsage(messageIdentity(message), usage)) frame.group.invalidate();
  }
  private elapsed(frame: FrameRecord): number | undefined {
    if (frame.startWall === undefined && !frame.baseMs) return undefined;
    const running = frame.paused || frame.startWall === undefined ? 0 : Math.max(0, this.now() - frame.startWall);
    return Math.max(0, frame.baseMs + running);
  }
  /** Observed native assistant text; closes the prior clean tool segment once per visible content block. */
  onVisibleBody(component: Component | undefined, message: TranscriptMessage, indexHint?: number, skipFold = false): void {
    if (!this.live || this.rebuilding || !component || !Array.isArray(message.content)) return;
    const seen = this.bodySegments.get(component);
    if (!seen) return;
    const visible = message.content.flatMap((block, index) => (indexHint === undefined || indexHint === index) && block?.type === "text" && block.text?.trim() ? [index] : []);
    if (!visible.length) return;
    this.ejectAssistantWithBody(component);
    this.thoughts.closePending(true);
    this.collapsePendingStatuses();
    const minAfter = this.current?.afterContentIndex ?? -1;
    if (!skipFold && visible.some((index) => !seen.has(index) && index > minAfter) && this.current?.group.counts.tools) {
      this.closeCurrentSegmentForBody();
    }
    for (const index of visible) seen.add(index);
  }
  /** Body text closes/freezes any idle current tool segment; pure thinking/toolCall messages never do. */
  onAssistantBody(message: TranscriptMessage | undefined, indexHint?: number): void {
    if (!this.live || this.rebuilding || !this.current) return;
    if (!hasVisibleText(message)) return;
    const minAfter = this.current.afterContentIndex;
    if (minAfter !== undefined) {
      if (indexHint !== undefined) {
        if (indexHint <= minAfter) return;
      } else if (Array.isArray(message?.content) && !message.content.some((b, i) => i > minAfter && b?.type === "text" && typeof b.text === "string" && !!b.text.trim())) {
        return;
      }
    }
    this.closeCurrentSegmentForBody();
  }
  responseForTool?: (id: string, activityId?: number) => number | undefined;
  private startFrameForTool(frame: FrameRecord): void {
    if (!frame.live || this.rebuilding) return;
    if (frame.paused) {
      this.resumeGroupForTool(frame);
      return;
    }
    if (frame.firstClockStart !== undefined) return;
    frame.firstClockStart = frame.startWall = this.now();
  }
  private refreshLive(): void {
    for (const frame of this.frames) if (frame.live) frame.group.setMetadata({ durationMs: this.elapsed(frame) });
  }
  remove(component: Component): void {
    const restore = this.toolUndo.get(component);
    if (restore) {
      restore(); this.toolUndo.delete(component);
      const index = this.componentUndo.indexOf(restore);
      if (index >= 0) this.componentUndo.splice(index, 1);
    }
    this.notes.delete(component);
    const id = (component as unknown as { toolCallId?: string }).toolCallId;
    if (id) { this.endPiToolWait(id); this.tools.delete(id); }
    if (component instanceof StatusGroup) {
      const idx = this.statusGroups.indexOf(component);
      if (idx >= 0) this.statusGroups.splice(idx, 1);
    }
    if (this.thoughts.remove(component)) return;
    const frame = this.owners.get(component);
    if (frame) { frame.group.removeChild(component); this.owners.delete(component); }
    else this.original.removeChild.call(this.chat, component);
  }
  nativeChildren(): Component[] {
    return this.chat.children.flatMap((child) =>
      child instanceof RunGroup || child instanceof ThoughtGroup || child instanceof StatusGroup ? child.children : [child],
    );
  }
  groupedNativeChildren(): Component[] {
    return [
      ...this.frames.flatMap((frame) => frame.group.children),
      ...this.thoughts.groupedChildren(),
      ...this.statusGroups.flatMap((group) => group.children),
    ];
  }
  logicalTail(): TranscriptContainer | RunGroup { return this.current?.acceptsRows ? this.current.group : this.chat; }
  insertRow(group: RunGroup, index: number, component: Component): void {
    const child = group.addRow(component);
    group.entries.pop(); group.children.pop();
    group.entries.splice(index, 0, child); group.children.splice(index, 0, component);
    const frame = this.frames.find((record) => record.group === group)!;
    this.owners.set(component, frame);
  }
  /** Translate native custom-entry indices through the same logical child seam. */
  spliceBefore(anchor: Component | undefined, components: Component[]): void {
    const frame = anchor && this.owners.get(anchor);
    if (frame) {
      let index = frame.group.children.indexOf(anchor!);
      if (index < 0) index = frame.group.children.length;
      for (const component of components) this.insertRow(frame.group, index++, component);
      return;
    }
    const topIndex = anchor ? this.chat.children.indexOf(anchor) : -1;
    if (topIndex >= 0) {
      this.chat.children.splice(topIndex, 0, ...components);
      return;
    }
    if (this.current?.acceptsRows) {
      let index = this.current.group.children.length;
      for (const component of components) this.insertRow(this.current.group, index++, component);
    } else {
      this.chat.children.push(...components);
    }
  }
  prepareRebuild(items: TranscriptMessage[], messageMeta?: Map<TranscriptMessage, { id: string }>): void {
    this.clearPiToolWaits();
    this.rebuildMessageMeta = messageMeta;
    this.visibleFooterTargets = new Set(items.flatMap((item) => {
      const id = messageMeta?.get(item)?.id ?? (item as unknown as { id?: string }).id ?? this.footerStore?.entryForMessage(item)?.id;
      return id ? [id] : [];
    }));
    for (const item of items) this.indexTime(item);
    this.message = undefined;
  }
  /** Apply `/visor` expand/collapse/errors action across grouped runs, thought groups, and status groups in this transcript. */
  controlGroups(action: "open" | "close" | "toggle" | "errors"): number {
    const visibleRuns = this.frames.map((frame) => frame.group).filter((group) => group.counts.tools > 0);
    const visibleThoughts = this.thoughts.visibleGroups();
    const visibleStatuses = this.statusGroups.filter((group) => group.lineCount > 0 && this.chat.children.includes(group));
    if (!visibleRuns.length && !visibleThoughts.length && !visibleStatuses.length) return 0;
    if (action === "toggle") {
      const ordered: Array<RunGroup | ThoughtGroup | StatusGroup> = [...visibleRuns, ...visibleThoughts, ...visibleStatuses].sort(
        (a, b) => this.chat.children.indexOf(a) - this.chat.children.indexOf(b),
      );
      const latest = ordered[ordered.length - 1];
      if (latest instanceof RunGroup) {
        latest.markTouched();
        latest.setLayerExpanded(!latest.expanded);
      } else {
        latest.toggle();
      }
      return 1;
    }
    for (const group of visibleRuns) {
      group.markTouched();
      if (action === "open") {
        group.setLayerExpanded(true);
      } else if (action === "close") {
        group.setLayerExpanded(false);
      } else {
        const hasErrors = group.counts.errors > 0;
        if (hasErrors) group.openErrors();
        else group.setLayerExpanded(false);
      }
    }
    for (const group of visibleThoughts) {
      if (action === "open") group.setManualExpanded(true);
      else group.setManualExpanded(false);
    }
    for (const group of visibleStatuses) {
      if (action === "open") group.setManualExpanded(true);
      else if (action === "errors") group.setManualExpanded(group.kind === "error");
      else group.setManualExpanded(false);
    }
    return visibleRuns.length + visibleThoughts.length + visibleStatuses.length;
  }
  private reset(): void {
    this.clearPiToolWaits();
    this.spacing.restore(this.chat.children);
    this.pendingCollapseFrames.clear();
    this.agyProse.clear();
    const visibleTargets = this.rebuilding ? this.visibleFooterTargets : undefined;
    this.clearActivitySummary(); this.clearTurnClocks(); this.visibleFooterTargets = visibleTargets;
    // Clearing/rebuilding the transcript is not settlement or a new request (e.g. automatic compaction).
    // Public session_start/session_tree and dispose cancel the transient scope explicitly.
    for (const undo of this.componentUndo.splice(0).reverse()) undo();
    for (const frame of this.frames) frame.group.clear();
    this.thoughts.clear();
    this.statusGroups.length = 0;
    this.frames.length = 0;
    this.cycleFrames.clear(); this.times.clear(); this.tools.clear(); this.agyRequestOutcomes.clear();
    this.agyTurn.clear(); this.seenExternalCalls.clear();
    this.externalTools.clear(); this.pendingExternalIds.clear(); this.liveExternalActive = false; this.mountedRequests.clear(); this.agyRequestTools.clear();
    this.owners = new WeakMap(); this.notes = new WeakMap(); this.toolUndo = new WeakMap(); this.counted = new WeakSet();
    this.current = undefined;
    this.original.clear.call(this.chat);
  }
  private fail(error: unknown): void {
        this.dispose();
    if (!this.warned) { this.warned = true; this.notice(`pi-visor: run grouping unavailable — ${error instanceof Error ? error.message : String(error)}; transcript stays flat`); }
  }
  dispose(): void {
        if (!this.active) return;
    this.clearActivitySummary(); this.clearTurnClocks(); this.lastActivityMessage = undefined; this.activityId = undefined;
    this.pendingBoundaryMessage = undefined; this.activityBoundaryMessage = undefined; this.footerStore?.reset();
    this.active = false;
    this.clearPiToolWaits();
    this.spacing.restore(this.chat.children);
    this.pendingCollapseFrames.clear();
    this.agyProse.clear();
    const children = Array.isArray(this.chat.children) ? this.chat.children : [];
    const hadGroups = this.frames.length > 0 || this.thoughts.hasGroups || this.statusGroups.length > 0;
    const flat = children.flatMap((child) =>
      child instanceof RunGroup || child instanceof ThoughtGroup || child instanceof StatusGroup ? [...child.children] : [child],
    );
    for (const undo of this.componentUndo.splice(0).reverse()) undo();
    for (const frame of this.frames) frame.group.clear();
    this.thoughts.clear();
    this.statusGroups.length = 0;
    if (hadGroups) Array.prototype.splice.call(children, 0, children.length, ...flat);
    this.frames.length = 0;
    this.cycleFrames.clear(); this.tools.clear(); this.agyRequestOutcomes.clear();
    this.agyTurn.clear(); this.seenExternalCalls.clear();
    this.externalTools.clear(); this.pendingExternalIds.clear(); this.liveExternalActive = false; this.mountedRequests.clear(); this.agyRequestTools.clear();
    this.current = undefined;
    this.owners = new WeakMap(); this.notes = new WeakMap();
    for (const undo of this.undo.splice(0).reverse()) undo();
  }
}
const captureKey = Symbol.for("pi.visor.run-integration.capture.v1");
interface CaptureRegistry { owner?: RunGrouping; original: (...args: any[]) => any; captures: Map<Mutable, Mutable> }

/** Capture the actual InteractiveMode, before initial history render, via its UI binding seam. */
export class RunGrouping {
  constructor(private readonly status = new StatusController()) {}
  private modes = new Map<Mutable, { controller: TranscriptGrouping; undo: Array<() => void> }>();
  private registry?: CaptureRegistry;
  private disabled = new WeakSet<object>();
  private unsubExternal?: () => void;
  private externalPi?: ExtensionAPI;
  private agyAdapter?: AgyAdapter;
  private turnBar?: TurnBar;
  private historicalRequests = new Set<string>();
  private v2Requests = new Map<string, RequestSnapshot>();
  private suppressedV2Entries = new Map<Mutable, Map<string, { entry: Mutable; slot: Component }>>();
  private historyMounts: Array<{ controller: TranscriptGrouping; frame: FrameRecord; requestId: string; boundary: string; revision: number; slots: Array<{ entryId: string; base: Component; replacement: Component }> }> = [];
  private originalCustom = new Map<Mutable, (...args: unknown[]) => unknown>();
  private ownsV2 = false;
  private warned = false;
  install(pi: ExtensionAPI, turnBar: TurnBar): void {
    this.turnBar = turnBar;
    const proto = InteractiveMode.prototype as unknown as Mutable;
    const registry = proto[captureKey] as CaptureRegistry | undefined;
    if (registry) {
      registry.owner?.dispose();
      this.registry = registry; registry.owner = this;
      // /reload reuses UI context and does not invoke its factory again.
      // Hand off the retained live instance before beforeSessionStart rebuild.
      for (const [mode, ui] of registry.captures) this.capture(mode, ui);
    }
    else if (typeof proto.createExtensionUIContext === "function") {
      const state: CaptureRegistry = { owner: this, original: proto.createExtensionUIContext, captures: new Map() };
      proto[captureKey] = state;
      proto.createExtensionUIContext = function (this: Mutable, ...args: unknown[]) {
        const ui = state.original.apply(this, args);
        state.captures.set(this, ui);
        state.owner?.capture(this, ui);
        return ui;
      };
      this.registry = state;
    }
    this.externalPi = pi;
    this.unsubExternal?.();
    this.unsubExternal = undefined;
    this.agyAdapter?.stop();
    this.agyAdapter = this.createAgyAdapter(pi);
    if (this.modes.size) this.agyAdapter?.start();
    pi.on("session_start", (_event, ctx) => {
      for (const { controller } of this.modes.values()) controller.cancelActivity();
      this.agyAdapter?.refresh();
      if (ctx.mode === "tui" && !this.modes.size) this.warn(ctx);
    });
    pi.on("session_tree", () => { for (const { controller } of this.modes.values()) controller.cancelActivity(); this.agyAdapter?.refresh(); });
    pi.on("session_compact", () => this.agyAdapter?.refresh());
    pi.on("session_shutdown", (event) => {
      this.dispose();
      if (event.reason !== "reload") this.registry?.captures.clear();
    });
  }
  private createAgyAdapter(pi: ExtensionAPI): AgyAdapter | undefined {
    const events = pi.events as unknown as Partial<AgyEventBus> | undefined;
    if (!events || typeof events.on !== "function" || typeof events.emit !== "function") return undefined;
    const modes = () => [...this.modes.entries()];
    const host: AgyHost = {
      sessionKey: () => {
        const mode = modes()[0]?.[0];
        const key = mode?.sessionManager?.getSessionId?.();
        return typeof key === "string" && key ? key : undefined;
      },
      history: () => {
        const branch = modes()[0]?.[0]?.sessionManager?.getBranch?.();
        if (!Array.isArray(branch)) return [];
        return branch.flatMap((item: Mutable) => item?.customType === "pi-agy-native-tools" && typeof item.id === "string"
          ? [{ id: item.id, customType: item.customType, data: item.data }]
          : []);
      },
      prepare: (requests, entries) => {
        for (const { request } of entries) this.historicalRequests.add(request.requestId);
        for (const request of requests) if (!this.historicalRequests.has(request.requestId)) this.v2Requests.set(request.requestId, request);
        for (const [mode, { controller }] of modes()) {
          this.prepareAgyHistory(mode, controller, entries, new Map(requests.map((request) => [request.requestId, request])));
          for (const request of this.v2Requests.values()) {
            if (request.tools.length && !controller.applyAgyRequest(request, mode.streamingComponent)) return false;
          }
        }
        return true;
      },
      commit: () => {
        for (const { controller, frame, slots } of this.historyMounts) {
          const children = controller.chat.children;
          if (slots.some(({ base }) => !children.includes(base))) return false;
          for (const { base, replacement } of slots) Array.prototype.splice.call(children, children.indexOf(base), 1, replacement);
          const at = children.indexOf(frame.group);
          const next = controller.frames.findIndex((other) => children.indexOf(other.group) > at);
          controller.frames.splice(next < 0 ? controller.frames.length : next, 0, frame);
        }
        for (const controller of new Set(this.historyMounts.map((mount) => mount.controller))) controller.renumberVisibleRuns();
        this.ownsV2 = true;
        this.turnBar?.setAgyClaim?.(true);
        return true;
      },
      rollback: () => {
        this.turnBar?.setAgyClaim?.(false);
        this.ownsV2 = false;
        this.v2Requests.clear();
        this.historicalRequests.clear();
        const mounts = this.historyMounts.splice(0);
        for (const { controller, frame, slots } of mounts) {
          for (const { base, replacement } of slots) {
            const children = controller.chat.children;
            const at = children.indexOf(replacement);
            if (at >= 0) Array.prototype.splice.call(children, at, 1, base);
          }
          const at = controller.frames.indexOf(frame);
          if (at >= 0) controller.frames.splice(at, 1);
          frame.group.clear();
        }
        for (const [mode, { controller }] of modes()) {
          controller.clearAgyRequests();
          for (const { entry, slot } of this.suppressedV2Entries.get(mode)?.values() ?? []) {
            const children = controller.chat.children;
            const index = children.indexOf(slot);
            if (index < 0) continue; // Pi may clear before entering renderSessionItems.
            Array.prototype.splice.call(children, index, 1);
            this.restoreBaseEntry(mode, entry, index);
          }
        }
        for (const controller of new Set(mounts.map((mount) => mount.controller))) controller.renumberVisibleRuns();
        this.suppressedV2Entries.clear();
      },
      update: (request, statusEligible = false) => {
        if (this.historicalRequests.has(request.requestId)) {
          // A decoded record without a trustworthy slot stays Native for the whole claim.
          for (const mount of this.historyMounts) {
            if (mount.requestId !== request.requestId || request.revision <= mount.revision || !request.tools.length ||
                request.outcome === "running" || (request.boundaryEntryId && request.boundaryEntryId !== mount.boundary) ||
                !mount.controller.chat.children.includes(mount.frame.group)) continue;
            mount.controller.updateAgyHistory(mount.frame.group, request);
            mount.revision = request.revision;
          }
          return;
        }
        this.v2Requests.set(request.requestId, request);
        if (statusEligible) this.turnBar?.onAgyRequest?.(request);
        for (const [mode, { controller }] of modes()) {
          const entries = mode.sessionManager?.getBranch?.() ?? [];
          const boundary = [...entries].reverse().find((entry: Mutable) => entry.type === "message" && entry.message?.role === "user")?.id;
          if (!controller.applyAgyRequest(request, mode.streamingComponent, statusEligible, boundary)) throw new Error("AGY Run mount failed");
          mode.ui?.requestRender?.();
        }
      },
      onLegacy: (enabled) => this.setLegacyEvents(pi, enabled),
      warn: (message) => { for (const [mode] of modes()) mode.ui?.notify?.(`pi-visor: ${message}`, "warning"); },
    };
    return new AgyAdapter(events as AgyEventBus, host);
  }
  /** Branch order supplies layout; decoded requests supply facts, never positions. */
  private prepareAgyHistory(mode: Mutable, controller: TranscriptGrouping, entries: readonly DecodedEntry[], latest: ReadonlyMap<string, RequestSnapshot>): void {
    const branch = mode.sessionManager?.getBranch?.();
    if (!Array.isArray(branch)) return;
    const byEntry = new Map(entries.map((decoded) => [decoded.entry.id, decoded]));
    const bases = new Map<string, Component | undefined>();
    for (const child of controller.chat.children) {
      const entry = (child as unknown as Mutable).entry;
      if (entry?.customType === "pi-agy-native-tools" && byEntry.has(entry.id)) {
        bases.set(entry.id, bases.has(entry.id) ? undefined : child);
      }
    }
    const requests = new Map<string, Array<{ decoded: DecodedEntry; base?: Component; boundary?: string }>>();
    let boundary: string | undefined;
    for (const item of branch) {
      if (item?.type === "custom_message" || (item?.type === "message" && item.message?.role === "user")) boundary = item.id;
      const decoded = byEntry.get(item?.id);
      if (!decoded) continue;
      const { request, legacy } = decoded;
      const bucket = requests.get(request.requestId) ?? [];
      requests.set(request.requestId, bucket);
      const trusted = boundary && (legacy || request.boundaryEntryId === boundary);
      bucket.push({ decoded, boundary: trusted ? boundary : undefined, base: bases.get(item.id) });
    }
    let index = controller.frames.length;
    for (const bucket of requests.values()) {
      const first = bucket[0];
      if (!first.boundary || bucket.some((slot) => slot.boundary !== first.boundary || !slot.base) ||
          new Set(bucket.map((slot) => slot.base)).size !== bucket.length) continue;
      const persisted = bucket.reduce((best, { decoded }) => decoded.request.revision > best.revision ? decoded.request : best, first.decoded.request);
      if (!persisted.tools.length || persisted.outcome === "running") continue;
      const candidate = latest.get(persisted.requestId);
      const request = candidate && candidate.revision > persisted.revision && candidate.tools.length && candidate.outcome !== "running" &&
        (!candidate.boundaryEntryId || candidate.boundaryEntryId === first.boundary) ? candidate : persisted;
      const frame = controller.prepareAgyHistory(request, ++index);
      const slots = bucket.map(({ base, decoded }, i) => ({ entryId: decoded.entry.id, base: base!, replacement: i === 0 ? frame.group : agySlot() }));
      this.historyMounts.push({ controller, frame, slots, requestId: request.requestId, boundary: first.boundary, revision: request.revision });
    }
  }
  /** Render with the original native custom-entry function into the flat transcript, never the current Run tail. */
  private restoreBaseEntry(mode: Mutable, entry: Mutable, index?: number): void {
    const custom = this.originalCustom.get(mode);
    if (!custom) return;
    const chat = mode.chatContainer;
    const streaming = mode.streamingComponent;
    const insert = (component: Component) => {
      const at = index === undefined ? chat.children.length : Math.min(index++, chat.children.length);
      Array.prototype.splice.call(chat.children, at, 0, component);
    };
    mode.chatContainer = { children: chat.children, addChild: insert };
    mode.streamingComponent = undefined;
    try { custom.call(mode, entry); }
    finally { mode.chatContainer = chat; mode.streamingComponent = streaming; }
  }
  private setLegacyEvents(pi: ExtensionAPI, enabled: boolean): void {
    this.unsubExternal?.();
    this.unsubExternal = undefined;
    if (!enabled || typeof pi.events?.on !== "function") return;
    // Subscription is not a presentation lease. Native restores its own message when a real claim is released;
    // discovery/rejection alone must never touch Pi's visibility or mount a working loader.
    this.unsubExternal = pi.events.on("pi-visor:external-tool", (raw) => {
      const event = raw as ExternalToolEvent;
      if (!event || typeof event.toolCallId !== "string") return;
      for (const [mode, { controller }] of this.modes.entries()) {
        // Legacy Native owns the AGY message; retire only Visor's own label.
        this.turnBar?.useLegacyWorking?.();
        if (controller.upsertExternalTool(event, mode.streamingComponent)) mode.ui?.requestRender?.();
      }
    });
  }
  private warn(ctx: ExtensionContext): void {
    if (this.warned) return;
    this.warned = true;
    ctx.ui.notify("pi-visor: run grouping unavailable; transcript stays flat", "warning");
  }
  capture(mode: Mutable, ui: Mutable): void {
    this.registry?.captures.set(mode, ui);
    if (this.modes.has(mode) || this.disabled.has(mode)) return;
    // Public setWorkingMessage sets the label, but cannot mount an indicator. Pi normally mounts
    // one at turn_start and removes it at agent_end (which can precede the actual settled boundary).
    // Only fill an empty slot using the host's own factory; never replace compaction/retry/summary.
    this.turnBar?.bindNativeHost?.({
      ensure: (label) => {
        if (mode.workingMessage === label && mode.workingVisible !== false && !mode.activeStatusIndicator) {
          mode.showWorkingStatusIndicator?.();
          mode.ui?.requestRender?.();
        }
      },
      release: (label, clear, handoff) => {
        if ("workingMessage" in mode && mode.workingMessage !== label) return;
        clear();
        if (!handoff || !mode.session?.isStreaming) mode.clearStatusIndicator?.("working");
        mode.ui?.requestRender?.();
      },
      repaint: () => mode.ui?.requestRender?.(),
    }, mode.ui);
    const undo: Array<() => void> = [];
    if (!mode.chatContainer) {
      this.disabled.add(mode);
      if (!this.warned) { this.warned = true; ui.notify("pi-visor: run grouping unavailable — chat container missing; transcript stays flat", "warning"); }
      return;
    }
    const footerStore = new TurnFooterStore({
      sessionKey: () => mode.sessionManager?.getSessionId?.(),
      branch: () => mode.sessionManager?.getBranch?.() ?? [],
      append: (data) => { if (!this.externalPi) throw new Error("Visor extension disposed"); this.externalPi.appendEntry(FOOTER_TYPE, data); },
    });
    const controller = new TranscriptGrouping(
      mode.chatContainer,
      () => ui.theme,
      (message) => {
        this.disabled.add(mode); this.warned = true; ui.notify(message, "warning");
      },
      Date.now,
      (toolName, toolCallId, args) => new ToolExecutionComponent(
        toolName,
        toolCallId,
        args,
        {
          showImages: mode.settingsManager?.getShowImages?.() ?? true,
          imageWidthCells: mode.settingsManager?.getImageWidthCells?.() ?? 60,
          outputPad: mode.outputPad ?? 1,
        },
        mode.getRegisteredToolDefinition?.(toolName),
        mode.ui ?? ui,
        mode.sessionManager?.getCwd?.() ?? process.cwd(),
      ),
      footerStore,
      () => typeof mode.outputPad === "number" && Number.isFinite(mode.outputPad) && mode.outputPad >= 0 ? mode.outputPad : 0,
    );
    try {
      for (const method of ["handleEvent", "addMessageToChat", "renderSessionItems", "addCustomEntryToChat", "showStatus"]) {
        if (typeof mode[method] !== "function") throw new Error(`Pi ${method} seam unavailable`);
      }
      if (!controller.install()) return;
      const noticeChat = mode.chatContainer;
      for (const method of ["showWarning", "showError"] as const) {
        const original = mode[method];
        const descriptor = Object.getOwnPropertyDescriptor(mode, method);
        if (typeof original !== "function" || !(descriptor ? descriptor.configurable : Object.isExtensible(mode))) continue;
        const kind: NoticeKind = method === "showError" ? "error" : "warning";
        undo.push(replace(mode, method, function (this: Mutable, ...args: unknown[]) {
          if (this !== mode || this.chatContainer !== noticeChat) return original.apply(this, args);
          controller.collapsePendingStatuses();
          const beforeLen = noticeChat.children.length;
          const res = controller.runAtTopLevel(() => original.apply(this, args));
          if (noticeChat.children.length === beforeLen + 2) {
            const spacer = noticeChat.children[beforeLen];
            const notice = noticeChat.children[beforeLen + 1];
            const message = args[0];
            if (isLongStatusMessage(message)) {
              controller.wrapLongStatus(message, spacer, notice, kind);
              return res;
            }
            const pad = typeof mode.outputPad === "number" ? mode.outputPad : 1;
            const noticeText = notice as { setPaddingX?: (n: number) => void } | undefined;
            if (pad > 1 && typeof noticeText?.setPaddingX === "function") noticeText.setPaddingX(pad);
          }
          return res;
        }));
      }
      const editor = mode.defaultEditor as Mutable | undefined;
      if (editor instanceof CustomEditor && typeof (editor as Mutable).renderTopBorder === "function") {
        const native = editor as Mutable;
        const renderTopBorder = native.renderTopBorder;
        undo.push(replace(native, "renderTopBorder", (width: number, hidden: number) => {
          const row: string = renderTopBorder.call(native, width, hidden);
          const indicator = mode.activeStatusIndicator;
          if (mode.defaultEditor !== native || mode.editor !== native || !mode.activeWorkingIndicatorEmbedded || !native.embedWorkingStatus ||
              !indicator || native.workingStatusIndicator !== indicator || typeof native.borderColor !== "function" ||
              !["working", "compaction", "retry", "branchSummary"].includes(indicator.kind)) return row;
          // Pi 1.5.2 caches the rendered frame (if any) and label in Loader.text.
          // Check the label in the emitted row: spinner-only overflow can have the
          // same border shape, but a hidden spinner still permits a visible label.
          if (!Array.isArray(indicator.frames) || !Number.isInteger(indicator.currentFrame) || typeof indicator.text !== "string") return row;
          const frame = indicator.frames[indicator.currentFrame] ?? ""; // Same fallback as Pi Loader.
          if (typeof frame !== "string") return row;
          const spinner = stripTerminalSequences(frame);
          const plain = stripTerminalSequences(row);
          const suffix = / ─+(?: (↑ \d+ more) ─*)?$/.exec(plain);
          if (!plain.startsWith("── ") || !suffix || visibleWidth(row) !== width) return row;
          const status = plain.slice(3, suffix.index);
          const spinnerPrefix = visibleWidth(spinner) ? `${spinner} ` : "";
          if (!status.startsWith(spinnerPrefix) || !status.slice(spinnerPrefix.length).trim() ||
              !stripTerminalSequences(indicator.text).startsWith(status)) return row;
          const left = native.borderColor("── "), right = native.borderColor(suffix[0]);
          if (!row.startsWith(left) || !row.endsWith(right)) return row;
          const shiftedSuffix = " ─" + suffix[0].slice(1);
          const shifted = native.borderColor("─ ") + row.slice(left.length, row.length - right.length) + native.borderColor(shiftedSuffix);
          const moved = stripTerminalSequences(shifted);
          if (visibleWidth(shifted) !== width || moved !== "─ " + status + shiftedSuffix) return row;
          const marker = suffix[1];
          if (marker && (marker !== `↑ ${hidden} more` ||
              visibleWidth(plain.slice(0, plain.lastIndexOf(marker))) !== visibleWidth(moved.slice(0, moved.lastIndexOf(marker))))) return row;
          return shifted;
        }));
      }
      controller.responseForTool = (id, activityId) => this.turnBar?.respondedAtForTool?.(id, activityId);
      undo.push(replace(mode, key, controller));
      const handle = mode.handleEvent;
      const toolSignals = new Map<string, AbortSignal>();
      undo.push(replace(mode, "handleEvent", async (event: Mutable) => {
        if (event.type === "agent_start") {
          toolSignals.clear();
          controller.begin();
        } else if (event.type === "agent_end" || event.type === "agent_settled") toolSignals.clear();
        const activity = this.turnBar?.snapshot;
        if (activity && (event.type === "agent_start" || event.type === "message_start" && event.message?.role === "user")) controller.beginActivity(activity.id);
        if (event.message) controller.beforeMessage(event.message);
        if (event.type === "message_start" || event.type === "message_update" || event.type === "message_end") {
          if (event.message) controller.observePiToolCalls(event.message);
        } else if ((event.type === "tool_execution_start" || event.type === "tool_execution_end") && !event.parentToolCallId) {
          const id = event.toolCallId;
          controller.endPiToolWait(id);
          const signal: unknown = mode.session?.agent?.signal;
          if (event.type === "tool_execution_start") {
            if (signal instanceof AbortSignal) toolSignals.set(id, signal);
            else toolSignals.delete(id);
          } else {
            const startedWith = toolSignals.get(id);
            toolSignals.delete(id);
            // Sample at this completion, not later at message replay or run settlement.
            if (startedWith?.aborted && signal === startedWith &&
                isAbortShapedResult({ ...event.result, durationMs: event.durationMs, isError: event.isError })) {
              controller.markLivePiAbort(id, mode.pendingTools?.get?.(id));
            }
          }
        }
        if ((event.type === "message_update" || event.type === "message_end") && event.message?.role === "assistant") {
          const sub = event.assistantMessageEvent;
          if (event.type === "message_update" && event.message.api === "agy-native") {
            // The partial object can already contain later text. Only the block carrying this
            // stream event is evidence of a visible segment, not all blocks on the mutable message.
            if ((sub?.type === "text_delta" || sub?.type === "text_end") && Number.isInteger(sub.contentIndex)) {
              controller.onVisibleBody(mode.streamingComponent, event.message, sub.contentIndex);
            }
          } else controller.onVisibleBody(mode.streamingComponent, event.message);
        }
        if (event.type === "message_update" && event.message?.role === "assistant") {
          const sub = event.assistantMessageEvent as { type?: string; delta?: string; contentIndex?: number } | undefined;
          const hasText = Array.isArray(event.message.content) && event.message.content.some(
            (b: { type?: string; text?: string }) => b.type === "text" && typeof b.text === "string" && b.text.trim().length > 0,
          );
          if (sub?.type === "text_delta" && (hasText || (typeof sub.delta === "string" && sub.delta.trim().length > 0))) {
            const idx = event.message.api === "agy-native" && Number.isInteger(sub.contentIndex) ? sub.contentIndex : undefined;
            controller.onAssistantBody(event.message, idx);
          }
        }
        const settled = event.type === "agent_settled" ? this.turnBar?.snapshot : undefined;
        const fence = settled ? footerStore.fence(settled.id) : undefined;
        // Canonical message_end persistence and body paint precede this true outer barrier. The host's
        // settled handler can shut Pi down, so commit facts now, but defer visible attachment until it returns.
        const footer = settled ? controller.persistActivity(settled, fence) : undefined;
        const ending = event.type === "message_end" && event.message?.role === "assistant" ? mode.streamingComponent : undefined;
        if (ending && event.message.stopReason === "aborted") {
          controller.stopPending([...(mode.pendingTools?.values?.() ?? []), ...controller.pendingExternalComponents()]);
        }
        await handle.call(mode, event);
        if (event.type === "message_start" && event.message?.role === "assistant" && event.message.api !== "agy-native") controller.onVisibleBody(mode.streamingComponent, event.message);
        if (event.type === "agent_end" || event.type === "compaction_end" || event.type === "auto_retry_end" ||
            event.type === "summarization_retry_finished") this.turnBar?.restoreNativeWorking?.();
        if (event.type === "message_end" && event.message?.role === "assistant") {
            controller.endAssistant(ending, event.message);
      // A body that only appears with the finished message (no delta stream) still pauses the Run.
      if (ending) controller.onAssistantBody(event.message);
    }
        if (event.type === "message_end") controller.addUsage(event.message);
        if (event.type === "agent_settled") {
          controller.finish();
          if (footer && JSON.stringify(this.turnBar?.snapshot) === JSON.stringify(settled) &&
              footerStore.records().some((record) => record.entryId === footer.entryId)) controller.mountFooter(footer);
        }
      }));
      const addMessage = mode.addMessageToChat;
      undo.push(replace(mode, "addMessageToChat", (message: TranscriptMessage, ...args: unknown[]) => {
        const previous = controller.message;
        controller.beforeMessage(message);
        try { return addMessage.call(mode, message, ...args); }
        finally { controller.bindFooterMessage(message, (args[0] as { messageId?: string } | undefined)?.messageId); controller.message = previous; controller.addUsage(message); }
      }));
      const rebuild = mode.renderSessionItems;
      undo.push(replace(mode, "renderSessionItems", (items: TranscriptMessage[], ...args: unknown[]) => {
        // Release before the native render loop. If Pi already cleared the tree, old slots are gone
        // and rollback cannot inject old records into the new tree. Reacquire from rendered slots.
        this.agyAdapter?.suspend();
        controller.rebuilding++;
        // Index timestamps without inventing operation order: the native loop still renders.
        controller.prepareRebuild(items, args[0] as Map<TranscriptMessage, { id: string }> | undefined);
        try { return rebuild.call(mode, items, ...args); }
        finally {
          controller.rebuilding--;
          this.agyAdapter?.refresh();
        }
      }));
      const thinking = mode.updateThinkingBlockVisibility;
      if (typeof thinking === "function") undo.push(replace(mode, "updateThinkingBlockVisibility", (...args: unknown[]) => {
        const originalChat = mode.chatContainer;
        mode.chatContainer = { children: controller.nativeChildren() };
        try { return thinking.apply(mode, args); }
        finally { mode.chatContainer = originalChat; }
      }));
      const alignOutputPad = (value: unknown): number => {
        if (value === 1) return 2;
        return typeof value === "number" && Number.isFinite(value) ? value : 2;
      };
      const syncComponentPad = (child: object, target: number) => {
        const candidate = child as { outputPad?: unknown; paddingX?: unknown; setOutputPad?: unknown };
        if (typeof candidate.setOutputPad !== "function") return;
        const current = typeof candidate.outputPad === "number"
          ? candidate.outputPad
          : typeof candidate.paddingX === "number"
            ? candidate.paddingX
            : undefined;
        if (current !== target) {
          (candidate as { setOutputPad(value: number): void }).setOutputPad(target);
        }
      };
      const paddingDescriptor = Object.getOwnPropertyDescriptor(mode, "outputPad");
      if (paddingDescriptor && "value" in paddingDescriptor) {
        let padding = alignOutputPad(mode.outputPad);
        for (const child of controller.nativeChildren()) syncComponentPad(child, padding);
        Object.defineProperty(mode, "outputPad", {
          configurable: true,
          get: () => padding,
          set: (value: number) => {
            const next = alignOutputPad(value);
            const changed = next !== padding;
            padding = next;
            if (changed) {
              for (const child of mode.chatContainer.children) syncComponentPad(child, next);
            }
            // Also keep nested originals aligned (e.g. direct child creation with default pad 1).
            for (const child of controller.groupedNativeChildren()) syncComponentPad(child, next);
          },
        });
        undo.push(() => Object.defineProperty(mode, "outputPad", { ...paddingDescriptor, value: padding }));
      }
      const session = mode.session;
      if (session && typeof session.abort === "function") {
        const abort = session.abort;
        undo.push(replace(session, "abort", (...args: unknown[]) => {
          controller.stopPending([...(mode.pendingTools?.values?.() ?? []), ...controller.pendingExternalComponents()]);
          return abort.apply(session, args);
        }));
      }
      const status = mode.showStatus;
      undo.push(replace(mode, "showStatus", (...args: unknown[]) => {
        controller.collapsePendingStatuses();
        const res = controller.runAtTopLevel(() => status.apply(mode, args));
        const message = args[0];
        if (isLongStatusMessage(message)) {
          controller.wrapLongStatus(message, mode.lastStatusSpacer, mode.lastStatusText, "status");
          return res;
        }
        const pad = typeof mode.outputPad === "number" ? mode.outputPad : 1;
        const statusText = mode.lastStatusText as { setPaddingX?: (n: number) => void } | undefined;
        if (pad > 1 && typeof statusText?.setPaddingX === "function") statusText.setPaddingX(pad);
        return res;
      }));
      const custom = mode.addCustomEntryToChat;
      this.originalCustom.set(mode, custom);
      undo.push(replace(mode, "addCustomEntryToChat", (...args: unknown[]) => {
        const entry = args[0] as { id?: string; customType?: string; timestamp?: string | number; data?: unknown } | undefined;
        if (entry?.customType === FOOTER_TYPE) {
          if (controller.rebuilding) {
            const record = footerStore.records().find((r) => r.entryId === entry.id);
            if (record) controller.mountFooter(record);
          }
          return undefined;
        }
        if (entry?.customType === "pi-agy-native-tools") {
          // History first renders its own native slots, then replaces them transactionally after claim.
          if (!controller.rebuilding && typeof entry.id === "string" && this.ownsV2) {
            if (this.historyMounts.some((mount) => mount.controller === controller && mount.slots.some(
              ({ entryId, replacement }) => entryId === entry.id && controller.chat.children.includes(replacement),
            ))) return undefined;
            const data = entry.data as { ui?: { request?: { requestId?: unknown } } } | undefined;
            const requestId = typeof data?.ui?.request?.requestId === "string" ? data.ui.request.requestId : undefined;
            const request = requestId ? this.v2Requests.get(requestId) : undefined;
            if (request) {
              if (controller.applyAgyRequest(request, mode.streamingComponent)) {
                let entries = this.suppressedV2Entries.get(mode);
                if (!entries) this.suppressedV2Entries.set(mode, entries = new Map());
                if (!entries.has(entry.id)) {
                  const slot = agySlot();
                  const children = controller.chat.children;
                  const at = children.indexOf(mode.streamingComponent);
                  Array.prototype.splice.call(children, at < 0 ? children.length : at, 0, slot);
                  entries.set(entry.id, { entry: entry as unknown as Mutable, slot });
                }
                return undefined;
              }
              this.agyAdapter?.abort();
            }
          }
          // Prevent a Native fallback from becoming a row in an unrelated ordinary Pi Run.
          if (controller.rebuilding) return this.restoreBaseEntry(mode, entry as unknown as Mutable);
        }
        const tail = controller.logicalTail();
        if (!(tail instanceof RunGroup)) return custom.apply(mode, args);
        const originalChat = mode.chatContainer;
        const array = [...tail.children];
        array.splice = (index: number, count: number, ...components: Component[]) => {
          for (const component of components) controller.insertRow(tail, index++, component);
          return [];
        };
        mode.chatContainer = { children: array, addChild: (component: Component) => controller.insertRow(tail, tail.children.length, component) };
        try { return custom.apply(mode, args); }
        finally { mode.chatContainer = originalChat; }
      }));
      this.modes.set(mode, { controller, undo });
      this.agyAdapter?.start();
    } catch (error) {
      this.disabled.add(mode);
      controller.dispose();
      for (const restore of undo.reverse()) restore();
      if (!this.warned) { this.warned = true; ui.notify(`pi-visor: run grouping unavailable — ${String(error)}; transcript stays flat`, "warning"); }
    }
  }
  /** Execute `/visor` action across captured TUI modes and request re-render. */
  control(action: "open" | "close" | "toggle" | "errors"): number {
    let total = 0;
    for (const [mode, { controller }] of this.modes.entries()) {
      const changed = controller.controlGroups(action);
      if (changed > 0) {
        total += changed;
        mode.ui?.requestRender?.();
      }
    }
    return total;
  }
  dispose(): void {
    this.agyAdapter?.stop();
    this.agyAdapter = undefined;
    this.historicalRequests.clear();
    this.v2Requests.clear();
    this.ownsV2 = false;
    this.suppressedV2Entries.clear();
    this.originalCustom.clear();
    this.unsubExternal?.();
    this.unsubExternal = undefined;
    for (const { controller, undo } of this.modes.values()) {
      controller.dispose();
      for (const restore of undo.reverse()) restore();
    }
    this.modes.clear();
    if (this.registry?.owner === this) this.registry.owner = undefined;
  }
}

export function groupingForMode(mode: object): TranscriptGrouping | undefined { return (mode as Mutable)[key]; }
