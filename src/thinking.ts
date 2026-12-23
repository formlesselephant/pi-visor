import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Spacer, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { formatDurSettled, formatDurShort, formatTokensShort, renderSimpleMarkdown, themeFg, wrapPlain } from "./format.js";
import { loadAssistantMessageModule } from "./pi-modules.js";

/** Add the thought-expansion accessors to a prototype and return the function that removes them again. */
export function installThinkingExpansion(proto: Record<string, unknown>): () => void {
  if (proto.__visorThinkExpandable) return () => {};
  const hadSet = Object.getOwnPropertyDescriptor(proto, "setExpanded");
  const hadExpanded = Object.getOwnPropertyDescriptor(proto, "expanded");
  proto.setExpanded = function (this: Record<string, unknown>, expanded: boolean) {
    if (!this.__visorHasThinking) return;
    if (!!this.__visorThinkExpanded === !!expanded) return;
    this.__visorThinkExpanded = !!expanded;
    try {
      (this as { invalidate?: () => void }).invalidate?.();
    } catch {}
  };
  Object.defineProperty(proto, "expanded", {
    configurable: true,
    get(this: Record<string, unknown>) {
      return !!this.__visorThinkExpanded;
    },
  });
  proto.__visorThinkExpandable = true;
  return () => {
    if (hadSet) Object.defineProperty(proto, "setExpanded", hadSet); else delete proto.setExpanded;
    if (hadExpanded) Object.defineProperty(proto, "expanded", hadExpanded); else delete proto.expanded;
    delete proto.__visorThinkExpandable;
  };
}

export interface ThoughtMetrics {
  live: boolean;
  durMs?: number;
  tokens: number;
}

export interface ThoughtLine {
  __visorThoughtLine: true;
  readonly expanded: boolean;
  setExpanded(expanded: boolean): void;
  handleMouse(event: TuiMouseEvent): { handled: true; render: true } | undefined;
  render(width: number): string[];
  renderInFrame?: (width: number) => string[];
  metrics?: () => ThoughtMetrics;
  invalidate(): void;
}

export type ThinkSnapshot = { durMs?: number; tokens: number };

/** One assistant stream, across multiple thinking intervals. Only its mounted owner can render live data. */
type ThoughtStream = {
  owner?: Record<string, unknown>;
  interval?: { startedAt: number; contentIndex?: number };
  frozen?: ThinkSnapshot;
};

type ThinkingBlock = { type?: string; thinking?: string; text?: string };
type NativeNode = { constructor?: { name?: string }; child?: NativeNode; paddingX?: number; lines?: number };
type LayoutBlock = {
  kind: "text" | "thinking"; first: number; last: number;
  firstVisibleThought?: number; node?: NativeNode; before?: NativeNode; pad?: number;
};
type ChatThoughtAnchor = { blockIndex: number; stream?: ThoughtStream; message: unknown; content: unknown[] };
const containsThought = (block: LayoutBlock, index: number) => block.kind === "thinking" && block.first <= index && index <= block.last;
const oneRowSpacer = (node?: NativeNode) => node?.constructor?.name === "Spacer" && node.lines === 1;

/** Verify Pi 1.5.2's content prefix using Markdown slot identity and native one-row spacers.
 * Empty or hidden thinking runs have a source position but no native child. The terminal
 * suffix is outside this layout. Shape checks support separate copies of the Pi modules.
 */
function nativeThinkingLayout(owner: Record<string, unknown>, content: ThinkingBlock[], stopReason: unknown, children: unknown[]) {
  const nodes = children as Array<NativeNode | undefined>;
  const markdown = owner.markdownSlots as Array<{ kind: string; markdown: NativeNode }> | undefined;
  const overrides = owner.thinkingVisibilityOverrides as Map<number, boolean> | undefined;
  if (!Array.isArray(markdown) || !(overrides instanceof Map) || typeof owner.hiddenThinkingLabel !== "string") return;
  const blocks: LayoutBlock[] = [];
  let row = 0, mk = 0, run = 0, needsSpacer = true;
  let leading: NativeNode | undefined;
  for (let i = 0; i < content.length; i++) {
    const first = i, block = content[i];
    const thought = block?.type === "thinking";
    let hidden = false, native = true;
    let firstVisibleThought: number | undefined;
    if (thought) {
      if (block.thinking?.trim()) firstVisibleThought = i;
      while (content[i + 1]?.type === "thinking") {
        if (content[++i].thinking?.trim()) firstVisibleThought ??= i;
      }
      const hasThoughtText = firstVisibleThought !== undefined;
      if (hasThoughtText) hidden = overrides.get(run++) ?? true;
      native = hasThoughtText && !(hidden && !owner.hiddenThinkingLabel.trim());
    } else if (block?.type !== "text" || !block.text?.trim()) continue;
    const kind = thought ? "thinking" : "text";
    const position = { kind, first, last: i, firstVisibleThought } as const;
    if (!native) { blocks.push(position); continue; }
    let before: NativeNode | undefined;
    if (needsSpacer) {
      before = nodes[row];
      if (!oneRowSpacer(before)) return;
      if (row++ === 0) leading = before;
    }
    const node = nodes[row++];
    if (!node || (thought && node.constructor?.name !== "MouseRegion")) return;
    const rendered = thought ? node.child : node;
    if (hidden) {
      if (rendered?.constructor?.name !== "Text") return;
    } else {
      const slot = markdown[mk++];
      if (slot?.kind !== kind || slot.markdown !== rendered) return;
    }
    blocks.push({ ...position, node, before, pad: rendered?.paddingX });
    needsSpacer = thought;
  }
  if (mk !== markdown.length) return;
  const terminal = stopReason === "length" || (!owner.hasToolCalls && (stopReason === "aborted" || stopReason === "error"));
  if (terminal ? !oneRowSpacer(nodes[row]) || nodes[row + 1]?.constructor?.name !== "Text" : row !== nodes.length) return;
  return { blocks, leading, end: row };
}

/** Only adjust the verified content prefix, never Markdown internals or the terminal suffix.
 * Run commentary takes ThoughtLine directly (renderInFrame), so these spacers are chat-only.
 */
function placeChatThought(children: unknown[], layout: NonNullable<ReturnType<typeof nativeThinkingLayout>>, anchor: LayoutBlock, line: ThoughtLine): void {
  const rows: unknown[] = [];
  let previous: LayoutBlock["kind"] | undefined;
  for (const block of layout.blocks) {
    const thought = block.kind === "thinking";
    if (thought && block !== anchor) continue;
    if (!previous) rows.push(layout.leading ?? new Spacer(1));
    else if (thought || previous === "thinking") rows.push(block.before && block.before !== layout.leading ? block.before : new Spacer(1));
    rows.push(thought ? line : block.node);
    previous = block.kind;
  }
  children.splice(0, layout.end, ...rows);
}

export class ThinkingManager {
  private accumulatedMs = 0;
  private hasMeasuredInterval = false;
  chars = 0;
  msgRef: unknown = null;
  activeId: string | null = null;
  private stream: ThoughtStream | null = null;
  private frozen = new WeakMap<object, ThinkSnapshot>();
  private frozenByContent = new WeakMap<unknown[], ThinkSnapshot>();
  private chatThoughtAnchors = new WeakMap<Record<string, unknown>, ChatThoughtAnchor>();
  pendingSnap: ThinkSnapshot | null = null;
  patchedInstances = new WeakSet<object>();
  private undo: Array<() => void> = [];

  tui: { requestRender: (force?: boolean) => void } | null = null;
  ctx: ExtensionContext | null = null;
  private warned = new Set<string>();

  get active(): boolean {
    return this.stream?.interval !== undefined;
  }

  get isActive(): boolean {
    return this.active;
  }

  resetForNewRun(ctx: ExtensionContext): void {
    this.ctx = ctx;
    this.accumulatedMs = 0;
    this.hasMeasuredInterval = false;
    this.chars = 0;
    this.msgRef = null;
    this.activeId = null;
    this.stream = null;
    this.pendingSnap = null;
  }

  /** Pi emits message_start before the streaming component's first updateContent, even with empty content. */
  beginMessage(message: unknown): void {
    if (this.stream) this.freezeThinking(this.msgRef);
    this.accumulatedMs = 0;
    this.hasMeasuredInterval = false;
    this.chars = 0;
    this.pendingSnap = null;
    this.msgRef = message ?? null;
    this.activeId = this.getMessageId(message);
    this.stream = {};
  }

  clearTui(): void {
    this.tui = null;
  }

  private messageContent(message: unknown): unknown[] | undefined {
    const content = (message as { content?: unknown } | null)?.content;
    return Array.isArray(content) ? content : undefined;
  }

  private matchesMessage(message: unknown): boolean {
    if (!message || !this.msgRef) return false;
    if (message === this.msgRef) return true;
    const id = this.getMessageId(message);
    if (id !== null && this.activeId !== null) return id === this.activeId;
    const content = this.messageContent(message);
    return content !== undefined && content === this.messageContent(this.msgRef);
  }

  private bindStream(owner: Record<string, unknown>, message: unknown, streaming: boolean): ThoughtStream | undefined {
    const stream = this.stream;
    if (!stream) return;
    // A historical constructor/update is non-streaming. Never enroll it based on content text, cache misses, or phase.
    if (!stream.owner && streaming && this.matchesMessage(message)) stream.owner = owner;
    if (stream.owner === owner && (streaming || this.matchesMessage(message))) return stream;
  }

  private getMessageId(message: unknown): string | null {
    try {
      const m = message as Record<string, unknown>;
      if (typeof m.id === "string") return m.id;
      if (typeof (m as { messageId?: unknown }).messageId === "string") return (m as { messageId?: string }).messageId!;
    } catch {}
    return null;
  }

  trackMessageUpdate(type: string | undefined, delta: string | undefined, message: unknown, contentIndex?: number): void {
    if (type === "thinking_start") {
      const nextId = this.getMessageId(message);
      // Pi's assistant lifecycle supplies the stream boundary. A component already bound at message_start
      // remains the same stream through no-ID partial replacements and through successive thinking blocks.
      const sameStream = this.stream && (this.matchesMessage(message) ||
        (this.stream.owner && (nextId === null || this.activeId === null)));
      if (!sameStream) this.beginMessage(message);
      else this.freezeThinking(this.msgRef);
      this.stream!.interval = { startedAt: Date.now(), contentIndex };
      this.msgRef = message ?? this.msgRef;
      this.activeId = nextId ?? this.activeId;
      this.pendingSnap = null;
      return;
    }
    const intervalIndex = this.stream?.interval?.contentIndex;
    const sameFragment = contentIndex === undefined || intervalIndex === undefined || contentIndex === intervalIndex;
    if (type === "thinking_delta") {
      if (this.active && !sameFragment) return;
      if (this.active && delta) this.chars += delta.length;
      if (this.active) this.msgRef = message ?? this.msgRef;
      this.snapshotPending(message);
      return;
    }
    if (type === "thinking_end") {
      if (sameFragment) this.freezeThinking(message);
      return;
    }
    // Body/tool-call output is the end of this thinking interval; execution and waits are never timed as thought.
    if (type === "text_start" || type === "text_delta" || type === "toolcall_start" || type === "toolcall_delta") {
      this.freezeThinking(message);
    }
  }

  /** Freeze a thinking interval at tool execution or a permission/question wait boundary. */
  freezeForBoundary(message?: unknown): void {
    this.freezeThinking(message ?? this.msgRef);
  }

  private freezeThinking(message: unknown): void {
    const stream = this.stream;
    if (!stream?.interval) return;
    this.accumulatedMs += Math.max(0, Date.now() - stream.interval.startedAt);
    this.hasMeasuredInterval = true;
    stream.interval = undefined;
    this.snapshotPending(message, this.accumulatedMs);
    if (this.pendingSnap) {
      this.rememberFrozen(this.msgRef, this.pendingSnap);
      this.rememberFrozen(this.stream?.owner?.lastMessage, this.pendingSnap);
    }
    this.msgRef = message ?? this.msgRef;
  }

  private snapshotPending(message: unknown, durationMs?: number): void {
    try {
      const interval = this.stream?.interval;
      const measuredDuration = durationMs ?? (interval
        ? this.accumulatedMs + Math.max(0, Date.now() - interval.startedAt)
        : this.hasMeasuredInterval ? this.accumulatedMs : undefined);
      const tokens = Math.round(this.chars / 4);
      const snap: ThinkSnapshot = { ...(measuredDuration !== undefined ? { durMs: measuredDuration } : {}), tokens };
      this.pendingSnap = snap;
      // Live snapshots are private to this stream, never cached as history.
      if (!this.active && this.hasMeasuredInterval && this.stream) {
        this.stream.frozen = snap;
        this.rememberFrozen(message, snap);
      }
    } catch {}
  }

  private rememberFrozen(message: unknown, snap: ThinkSnapshot): void {
    const content = this.messageContent(message);
    if (!content) return;
    this.frozen.set(message as object, snap);
    this.frozenByContent.set(content, snap);
  }

  finalizeMessage(msg: Record<string, unknown>): void {
    this.freezeThinking(msg);
    if (this.stream?.frozen) this.rememberFrozen(msg, this.stream.frozen);
    // TurnBar already accepted this message_end for the active assistant. Transfer
    // only the mounted owner's displayed position; no stream survives this handoff.
    const owner = this.stream?.owner;
    if (owner) {
      const anchor = this.chatThoughtAnchors.get(owner);
      if (anchor?.stream && anchor.stream === this.stream) {
        const content = this.messageContent(msg);
        if (content) this.chatThoughtAnchors.set(owner, { blockIndex: anchor.blockIndex, message: msg, content });
        else this.chatThoughtAnchors.delete(owner);
      }
    }
    this.stream = null;
    this.pendingSnap = null;
    this.msgRef = null;
    this.activeId = null;
    this.accumulatedMs = 0;
    this.hasMeasuredInterval = false;
    this.chars = 0;
  }

  private synthesizeSnap(message: unknown): ThinkSnapshot | null {
    try {
      const m = message as { content?: Array<{ type?: string; thinking?: string; thinkingSignature?: string }> };
      if (!m || !Array.isArray(m.content)) return null;
      let totalChars = 0;
      for (const b of m.content) {
        if (b?.type === "thinking" && typeof b.thinking === "string") totalChars += b.thinking.length;
      }
      if (totalChars === 0) return null;
      // Historical content has no measured interval; never synthesize a fake `0s` duration.
      return { tokens: Math.round(totalChars / 4) };
    } catch {
      return null;
    }
  }

  computeMetrics(snap: ThinkSnapshot | null, owner: Record<string, unknown>, stream?: ThoughtStream): ThoughtMetrics {
    const now = Date.now();
    const bound = stream?.owner === owner;
    // Cache entries describe previous intervals. Only the mounted owner of the current stream may use the live clock.
    const interval = bound && stream === this.stream ? stream?.interval : undefined;
    const live = interval !== undefined;
    const frozen = (bound ? stream?.frozen : undefined) ?? snap;
    const durMs = interval ? Math.max(0, now - interval.startedAt + this.accumulatedMs) : frozen?.durMs;
    const tokens = live ? Math.round(this.chars / 4) : (frozen?.tokens ?? 0);
    return { live, ...(durMs !== undefined ? { durMs } : {}), tokens };
  }

  buildLine(snap: ThinkSnapshot | null, owner: Record<string, unknown>, stream?: ThoughtStream): string {
    const { live, durMs, tokens } = this.computeMetrics(snap, owner, stream);
    const dot = themeFg(this.ctx, live ? "text" : "dim", "●");
    const label = themeFg(this.ctx, "text", live ? "Thinking" : "Thought");
    const stats: string[] = [];
    if (durMs !== undefined) stats.push(live ? formatDurShort(durMs) : formatDurSettled(durMs));
    // Character-derived figures are estimates, including historical content without provider usage.
    if (tokens > 0) stats.push(`~${formatTokensShort(tokens)} out`);
    const meta = stats.length ? themeFg(this.ctx, "muted", ` · ${stats.join(" · ")}`) : "";
    return `${dot} ${label}${meta}`;
  }

  makeThoughtLine(owner: Record<string, unknown>, snap: ThinkSnapshot | null, padVal: number, stream?: ThoughtStream): ThoughtLine {
    const self = this;
    const renderAtPad = (width: number, padCount: number): string[] => {
      const safePad = Math.max(0, padCount);
      const pad = " ".repeat(safePad);
      const text = typeof owner.__visorThinking === "string" ? owner.__visorThinking : "";
      const expanded = !!owner.__visorThinkExpanded;
      const head = pad + self.buildLine(snap, owner, stream);
      if (!expanded || !text.trim()) return [head];
      const styled = renderSimpleMarkdown(text.trim(), (color, s) => themeFg(self.ctx, color, s));
      const body = wrapPlain(styled, Math.max(1, width - safePad - 2));
      return [head, ...body.map((l) => (l ? pad + "  " + l : ""))];
    };
    return {
      __visorThoughtLine: true,
      get expanded() { return !!owner.__visorThinkExpanded; },
      setExpanded(expanded: boolean) {
        if (!!owner.__visorThinkExpanded === !!expanded) return;
        owner.__visorThinkExpanded = !!expanded;
        try { (owner as { invalidate?: () => void }).invalidate?.(); } catch {}
      },
      handleMouse(event) {
        // Only a primary click strictly inside this line's own cell box toggles it. Out-of-bounds,
        // non-finite coordinates, press/release, drag, wheel and motion belong to someone else.
        if (event.type !== "click" || event.button !== "left") return undefined;
        const inside = [event.x, event.y, event.width, event.height].every(Number.isFinite)
          && event.x >= 0 && event.x < event.width && event.y >= 0 && event.y < event.height;
        if (!inside) return undefined;
        this.setExpanded(!this.expanded);
        return { handled: true, render: true };
      },
      render: (width: number) => renderAtPad(width, padVal),
      renderInFrame: (width: number) => renderAtPad(width, 0),
      metrics: () => self.computeMetrics(snap, owner, stream),
      invalidate() {},
    };
  }

  captureThinking(owner: Record<string, unknown>, message: unknown): void {
    try {
      const content = (message as { content?: Array<{ type?: string; thinking?: string }> } | null)?.content;
      const blocks = Array.isArray(content)
        ? content
            .filter((c) => c?.type === "thinking" && typeof c.thinking === "string" && c.thinking.trim())
            .map((c) => (c.thinking as string).trim())
        : [];
      owner.__visorThinking = blocks.join("\n\n");
      owner.__visorHasThinking = blocks.length > 0;
      // Timing starts only from a real thinking_start event; historical render time is not a duration.
    } catch {}
  }

  resolveSnap(message: unknown): ThinkSnapshot | null {
    const content = this.messageContent(message);
    return this.frozen.get(message as object) ?? (content && this.frozenByContent.get(content))
      ?? this.synthesizeSnap(message);
  }

  isLiveForMessage(message: unknown): boolean {
    return this.active && this.matchesMessage(message);
  }

  private patchViaTuiInstance(): boolean {
    try {
      const tui = this.tui as unknown as Record<string, unknown> | null;
      if (!tui) return false;
      const candidates: unknown[] = [];
      const seen = new WeakSet<object>();
      const queue: unknown[] = [tui];
      let steps = 0;
      while (queue.length && steps < 500) {
        steps++;
        const cur = queue.shift() as Record<string, unknown> | null;
        if (!cur || typeof cur !== "object" || seen.has(cur as object)) continue;
        seen.add(cur as object);
        try {
          const proto = Object.getPrototypeOf(cur) as Record<string, unknown> | null;
          const ctor = (proto as { constructor?: { name?: string } })?.constructor;
          if (ctor?.name === "AssistantMessageComponent" && typeof (cur as { updateContent?: unknown }).updateContent === "function") {
            candidates.push(cur);
          }
        } catch {}
        for (const key of ["children", "contentContainer", "root", "child", "components", "_children"]) {
          const val = cur[key];
          if (Array.isArray(val)) queue.push(...val);
          else if (val && typeof val === "object") queue.push(val);
        }
        try {
          for (const k of Object.keys(cur)) {
            const v = cur[k];
            if (v && typeof v === "object" && !seen.has(v as object) && queue.length < 500) {
              if (Array.isArray(v)) queue.push(...(v as unknown[]));
              else queue.push(v);
            }
          }
        } catch {}
      }
      for (const candidate of candidates) {
          const c = candidate as Record<string, unknown>;
          if (this.patchedInstances.has(c as object)) continue;
          const orig = c.updateContent as ((msg: unknown, streaming?: boolean) => void) | undefined;
          if (orig && !(orig as unknown as Record<string, unknown>).__visorThinkPatched) {
              this.wrapUpdateContent(c, orig, "tui-instance-override");
              this.patchedInstances.add(c as object);
          }
      }
      return true;
    } catch { return false; }
  }

  private selectChatThought(owner: Record<string, unknown>, blocks: LayoutBlock[], message: unknown, content: ThinkingBlock[], stream?: ThoughtStream) {
    const saved = this.chatThoughtAnchors.get(owner);
    const sameMessage = saved && (stream ? stream === saved.stream : message === saved.message || content === saved.content);
    if (sameMessage) {
      const block = blocks.find((candidate) => containsThought(candidate, saved.blockIndex));
      if (block) return { block, keep: { ...saved, message, content } };
    }
    // An unrelated message or a removed position must reselect from verified slots.
    this.chatThoughtAnchors.delete(owner);
    const index = stream?.interval?.contentIndex;
    const confirmed = index !== undefined && content[index]?.type === "thinking" ? index : undefined;
    for (const block of blocks) {
      const actual = block.firstVisibleThought;
      const placeholder = confirmed !== undefined && containsThought(block, confirmed) ? confirmed : undefined;
      const blockIndex = actual === undefined ? placeholder : Math.min(actual, placeholder ?? actual);
      if (blockIndex !== undefined) return { block, keep: stream ? { blockIndex, stream, message, content } : undefined };
    }
  }

  private wrapUpdateContent(proto: Record<string, unknown>, wrapped: (msg: unknown, streaming?: boolean) => void, via?: string): void {
    const self = this;
    // A reload leaves the previous instance's wrapper on the prototype: patch the native method beneath it.
    type Patchable = ((msg: unknown, streaming?: boolean) => void) & { __visorThinkPatched?: boolean; __visorBase?: Patchable };
    let orig = wrapped as Patchable;
    while (orig.__visorThinkPatched && orig.__visorBase) orig = orig.__visorBase;
    const hadOwn = Object.prototype.hasOwnProperty.call(proto, "updateContent");
    const patched = function (this: Record<string, unknown>, message: unknown, isStreaming?: boolean) {
      try { this.hideThinkingBlock = true; } catch {}
      orig.call(this, message, isStreaming);
      const owner = this;
      const stream = self.bindStream(owner, message, owner.isStreaming === true);
      self.captureThinking(owner, message);
      try {
        const m = message as { content?: ThinkingBlock[]; stopReason?: unknown } | null;
        if (!m || !Array.isArray(m.content) || !m.content.some((c) => c?.type === "thinking")) {
          self.chatThoughtAnchors.delete(owner);
          return;
        }
        const container = this.contentContainer as { children?: unknown[] } | undefined;
        const kids = container?.children;
        if (!Array.isArray(kids)) return;
        const layout = nativeThinkingLayout(owner, m.content, m.stopReason, kids);
        if (!layout) return;
        const selected = self.selectChatThought(owner, layout.blocks, message, m.content, stream);
        if (!selected) return;
        const pad = selected.block.pad ?? (typeof owner.outputPad === "number" ? owner.outputPad : 1);
        const line = self.makeThoughtLine(owner, self.resolveSnap(message), pad, stream);
        placeChatThought(kids, layout, selected.block, line);
        const anchor = selected.keep;
        if (!anchor) return;
        if (self.chatThoughtAnchors.has(owner)) self.chatThoughtAnchors.set(owner, anchor);
        else {
          // An empty start can be replaced before the host paints. Only a row that
          // rendered while current can reserve a position beyond its interval.
          const onRender = (render: (width: number) => string[]) => (width: number) => {
            const rows = render(width);
            if (anchor.stream === self.stream && container?.children === kids && !self.chatThoughtAnchors.has(owner)) {
              self.chatThoughtAnchors.set(owner, anchor);
            }
            return rows;
          };
          line.render = onRender(line.render);
          if (line.renderInFrame) line.renderInFrame = onRender(line.renderInFrame);
        }
      } catch {}
    };
    (patched as unknown as Record<string, unknown>).__visorThinkPatched = true;
    (patched as unknown as Record<string, unknown>).__visorBase = orig;
    proto.updateContent = patched as unknown as (msg: unknown) => void;
    this.undo.push(() => {
      if (proto.updateContent !== patched) return; // a later owner wraps ours; leave it alone
      if (hadOwn) proto.updateContent = wrapped; else delete proto.updateContent;
    });
    this.undo.push(installThinkingExpansion(proto));
  }

  /** Remove every prototype/instance patch this manager installed, newest first. */
  uninstallPatch(): void {
    for (const restore of this.undo.splice(0).reverse()) { try { restore(); } catch {} }
    this.patchedInstances = new WeakSet();
  }

  installPatch(ctxForNotify?: ExtensionContext): boolean {
    let mod: Record<string, unknown> | null = null;
    try { mod = loadAssistantMessageModule(); } catch {}
    if (!mod) return this.patchViaTuiInstance();
    const Cls = mod.AssistantMessageComponent as { prototype: Record<string, unknown> } | undefined;
    const orig = Cls?.prototype?.updateContent as ((msg: unknown, streaming?: boolean) => void) | undefined;
    if (!Cls || typeof orig !== "function") return false;
    this.wrapUpdateContent(Cls.prototype, orig);
    return true;
  }
}
