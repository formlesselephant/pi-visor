import { Markdown, Spacer, type Component } from "@earendil-works/pi-tui";
import type { RunGroup } from "./run-group.js";
import type { TranscriptContainer, TranscriptMessage } from "./run-integration.js";

export interface AgySegmentPlacement {
  segment: number;
  afterContentIndex: number;
  group: RunGroup;
}

type NativeAssistant = Component & {
  lastMessage?: TranscriptMessage;
  isStreaming?: boolean;
  outputPad?: number;
  markdownTheme?: ConstructorParameters<typeof Markdown>[3];
  contentContainer?: { children: Component[] };
  markdownSlots?: Array<{ kind: string; markdown: Component }>;
  updateContent?: (message: TranscriptMessage, streaming?: boolean) => void;
};

interface OwnerState {
  requestId: string;
  chat: TranscriptContainer;
  hiddenIndices: Set<number>;
  extracted: Map<number, { text: string; component: Component; before: RunGroup }>;
  undo?: () => void;
}

function visibleTextIndices(message: TranscriptMessage | undefined): number[] {
  if (!Array.isArray(message?.content)) return [];
  return message.content.flatMap((block, index) =>
    block?.type === "text" && typeof block.text === "string" && block.text.trim().length > 0 ? [index] : [],
  );
}

/**
 * Deterministic UI API v2 interleaver: uses immutable `segment` and `afterContentIndex`
 * tool anchors to place each tool group directly after its preceding prose block in
 * `chat.children`, without moving Commentary into any RunGroup or guessing stream order.
 */
export class AgyProse {
  private owners = new Map<Component, OwnerState>();
  private byRequest = new Map<string, Component>();

  sync(
    owner: Component | undefined,
    chat: TranscriptContainer,
    requestId: string,
    placements: readonly AgySegmentPlacement[],
  ): void {
    if (!owner || !placements.length) return;
    const native = owner as NativeAssistant;
    if (!Array.isArray(native.markdownSlots) || !Array.isArray(native.contentContainer?.children) || typeof native.updateContent !== "function") {
      return;
    }
    const ordered = [...placements].sort((a, b) => a.segment - b.segment);
    const hasAnyBeforeText = ordered.some((p) => p.afterContentIndex >= 0);
    if (!hasAnyBeforeText) {
      // Every tool arrived before any text: place groups in segment order directly before owner.
      const ownerAt = chat.children.indexOf(owner);
      if (ownerAt >= 0) {
        for (const p of ordered) {
          const cur = chat.children.indexOf(p.group);
          const target = chat.children.indexOf(owner);
          if (cur >= 0 && cur < target) continue;
          if (cur >= 0) Array.prototype.splice.call(chat.children, cur, 1);
          Array.prototype.splice.call(chat.children, Math.max(0, chat.children.indexOf(owner)), 0, p.group);
        }
      }
      return;
    }

    let state = this.owners.get(owner);
    if (!state) {
      state = { requestId, chat, hiddenIndices: new Set(), extracted: new Map() };
      this.owners.set(owner, state);
      this.byRequest.set(requestId, owner);
    }

    if (!state.undo) {
      const original = native.updateContent;
      const hadOwn = Object.hasOwn(native, "updateContent");
      const currentState = state;
      const wrapped: NonNullable<NativeAssistant["updateContent"]> = (message, streaming) => {
        original.call(native, message, streaming);
        if (!currentState.hiddenIndices.size) return;
        const children = native.contentContainer?.children;
        const slots = native.markdownSlots?.filter((slot) => slot.kind === "text");
        if (!Array.isArray(children) || !Array.isArray(slots)) return;
        const texts = visibleTextIndices(message);
        if (slots.length !== texts.length || !slots.every((slot) => children.includes(slot.markdown))) return;
        const toRemove = new Set<Component>();
        for (const contentIndex of currentState.hiddenIndices) {
          const slotIdx = texts.indexOf(contentIndex);
          if (slotIdx < 0) continue;
          const markdown = slots[slotIdx].markdown;
          const childIdx = children.indexOf(markdown);
          if (childIdx >= 0) {
            toRemove.add(markdown);
            const prev = children[childIdx - 1];
            if (prev instanceof Spacer) toRemove.add(prev);
          }
        }
        if (!toRemove.size) return;
        for (let i = children.length - 1; i >= 0; i--) {
          if (toRemove.has(children[i])) children.splice(i, 1);
        }
        // Remove dangling leading spacer if every visible block was extracted.
        if (children.length && children.every((child) => child.constructor?.name === "Spacer")) {
          children.splice(0);
        }
      };
      native.updateContent = wrapped;
      state.undo = () => {
        if (native.updateContent !== wrapped) return;
        if (hadOwn) native.updateContent = original;
        else delete native.updateContent;
        if (native.lastMessage) original.call(native, native.lastMessage, native.isStreaming);
      };
    }

    const message = native.lastMessage;
    const texts = visibleTextIndices(message);
    const pad = typeof native.outputPad === "number" && Number.isFinite(native.outputPad) && native.outputPad >= 0 ? native.outputPad : 1;
    const nextHidden = new Set<number>();

    // Determine which segment group sits right after each text block preceding any tool group.
    for (const contentIndex of texts) {
      const target = ordered.find((p) => p.afterContentIndex >= contentIndex);
      if (!target) continue; // Text after all tool groups stays inside the native assistant component.
      nextHidden.add(contentIndex);
      const block = Array.isArray(message?.content) ? message.content[contentIndex] : undefined;
      const text = typeof block?.text === "string" ? block.text.trim() : "";
      if (!text) continue;
      const existing = state.extracted.get(contentIndex);
      if (existing && existing.text === text && existing.before === target.group && chat.children.includes(existing.component)) {
        continue;
      }
      if (existing) {
        const oldAt = chat.children.indexOf(existing.component);
        if (oldAt >= 0) Array.prototype.splice.call(chat.children, oldAt, 1);
      }
      const component: Component = native.markdownTheme
        ? new Markdown(text, pad, 0, native.markdownTheme)
        : { render: () => [], invalidate() {} };
      const groupAt = chat.children.indexOf(target.group);
      const ownerAt = chat.children.indexOf(owner);
      const insertAt = groupAt >= 0 ? groupAt : ownerAt >= 0 ? ownerAt : chat.children.length;
      Array.prototype.splice.call(chat.children, insertAt, 0, component);
      state.extracted.set(contentIndex, { text, component, before: target.group });
    }

    // Keep each segment group immediately before `owner` (in ascending segment order).
    for (const p of ordered) {
      const ownerAt = chat.children.indexOf(owner);
      if (ownerAt < 0) break;
      const curAt = chat.children.indexOf(p.group);
      if (curAt >= 0 && curAt > ownerAt) {
        Array.prototype.splice.call(chat.children, curAt, 1);
        Array.prototype.splice.call(chat.children, chat.children.indexOf(owner), 0, p.group);
      }
    }

    // Remove extracted entries that no longer precede any tool group.
    for (const [contentIndex, entry] of [...state.extracted.entries()]) {
      if (nextHidden.has(contentIndex)) continue;
      const oldAt = chat.children.indexOf(entry.component);
      if (oldAt >= 0) Array.prototype.splice.call(chat.children, oldAt, 1);
      state.extracted.delete(contentIndex);
    }

    state.hiddenIndices = nextHidden;
    if (native.lastMessage) native.updateContent(native.lastMessage, native.isStreaming);
  }

  removeRequest(requestId: string): void {
    const owner = this.byRequest.get(requestId);
    if (!owner) return;
    this.releaseOwner(owner);
  }

  private releaseOwner(owner: Component): void {
    const state = this.owners.get(owner);
    if (!state) return;
    for (const entry of state.extracted.values()) {
      const at = state.chat.children.indexOf(entry.component);
      if (at >= 0) Array.prototype.splice.call(state.chat.children, at, 1);
    }
    state.extracted.clear();
    state.hiddenIndices.clear();
    state.undo?.();
    this.owners.delete(owner);
    this.byRequest.delete(state.requestId);
  }

  clear(): void {
    for (const owner of [...this.owners.keys()]) this.releaseOwner(owner);
    this.owners.clear();
    this.byRequest.clear();
  }
}
