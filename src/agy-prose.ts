import type { Component } from "@earendil-works/pi-tui";
import type { AssistantMessageComponent } from "@earendil-works/pi-coding-agent";
import type { RunGroup } from "./run-group.js";
import type { TranscriptMessage } from "./run-integration.js";

type Target = { request: string; group: RunGroup; tool: Component };
type Block = { text?: string; target?: Target; row?: Component; hidden?: boolean };
type Journal = { revision: number; phase: string; valid: boolean; queue: Block[]; unconfirmed: Set<Block> };
type Native = Component & {
  lastMessage: TranscriptMessage;
  isStreaming: boolean;
  contentContainer: { children: Component[] };
  markdownSlots: Array<{ kind: string; markdown: Component }>;
  updateContent(message: TranscriptMessage, streaming?: boolean): void;
};

/** Join independent public tool snapshots and native text-block events without rewriting a message. */
export class AgyProse {
  private streams = new Map<Component, { request: string; blocks: Map<number, Block>; undo?: () => void }>();

  private journals = new Map<string, Journal>();

  snapshot(request: string, revision: number, phase: string): void {
    const previous = this.journals.get(request);
    if (previous && revision <= previous.revision) return;
    // In the verified Native stream, entering public `writing` occurs immediately before it emits
    // a new text_start. Join the two ordered sequences only from a contiguous request start;
    // replays that begin mid-request or a revision gap have no safe ordinal correspondence.
    const journal = previous ?? { revision: 0, phase: "", valid: revision === 1 && phase === "connecting", queue: [], unconfirmed: new Set<Block>() };
    if (revision !== journal.revision + 1) {
      journal.valid = false;
      journal.queue.length = 0;
      journal.unconfirmed.clear();
    }
    if (journal.valid && phase === "writing" && journal.phase !== "writing") {
      const block: Block = {};
      journal.queue.push(block);
      journal.unconfirmed.add(block);
    }
    journal.revision = revision;
    journal.phase = phase;
    this.journals.set(request, journal);
  }

  text(owner: Component, message: TranscriptMessage, type: string | undefined, index: number | undefined, request?: string): boolean {
    if ((type !== "text_start" && type !== "text_delta" && type !== "text_end") || index === undefined || !Array.isArray(message.content)) return false;
    const content = message.content[index];
    if (content?.type !== "text") return false;
    let stream = this.streams.get(owner);
    if (!stream) {
      if (!request) return false; // Without an unambiguous live request there is nothing to join.
      stream = { request, blocks: new Map() };
      this.streams.set(owner, stream);
    }
    let block = stream.blocks.get(index);
    if (!block) {
      const journal = this.journals.get(stream.request);
      if (type === "text_start" && journal?.valid) block = journal.queue.shift();
      if (!block && journal?.valid) {
        // Missing a start/epoch means later blocks could shift by one. Stop joining queued epochs.
        journal.valid = false;
        journal.queue.length = 0;
        journal.unconfirmed.clear();
      }
      block ??= {};
      stream.blocks.set(index, block);
    }
    if (type === "text_end") block.text = content.text;
    this.project(owner, stream);
    return !!block.target;
  }

  tool(owner: Component | undefined, target: Target): void {
    const journal = this.journals.get(target.request);
    if (journal?.valid) {
      for (const block of journal.unconfirmed) block.target ??= target;
      journal.unconfirmed.clear();
    }
    if (!owner) return;
    const stream = this.streams.get(owner);
    if (!stream || stream.request !== target.request) return;
    // A tool snapshot can beat delivery of text_end. Reserve its exact position now; only a real
    // text_end for the observed content index may materialize the note. Never use reading phase alone.
    for (const block of stream.blocks.values()) block.target ??= target;
    this.project(owner, stream);
  }

  private project(owner: Component, stream: { blocks: Map<number, Block>; undo?: () => void }): void {
    const ready = [...stream.blocks.entries()].filter(([, block]) => block.target && block.text && !block.row).sort(([a], [b]) => a - b);
    if (!ready.length) return;
    const native = owner as Native;
    if (!Array.isArray(native.markdownSlots) || !Array.isArray(native.contentContainer?.children) || typeof native.updateContent !== "function") return;
    if (!stream.undo) {
      const original = native.updateContent;
      const hadOwn = Object.hasOwn(native, "updateContent");
      const wrapped: Native["updateContent"] = (message, streaming) => {
        original.call(native, message, streaming);
        const children = native.contentContainer.children;
        const slots = native.markdownSlots.filter((slot) => slot.kind === "text");
        const texts = Array.isArray(message.content) ? message.content.flatMap((value, i) => value.type === "text" && value.text?.trim() ? [i] : []) : [];
        for (const block of stream.blocks.values()) block.hidden = false;
        if (!Array.isArray(message.content) || slots.length !== texts.length || !slots.every((slot) => children.includes(slot.markdown))) return;
        for (const [i, block] of stream.blocks) {
          if (!block.row || message.content[i]?.text !== block.text) continue;
          const slot = slots[texts.indexOf(i)];
          if (!slot) continue;
          children.splice(children.indexOf(slot.markdown), 1);
          block.hidden = true;
        }
        // The native assistant adds a leading Spacer even when this was its only visible block.
        if (children.length && children.every((child) => child.constructor.name === "Spacer")) children.splice(0);
      };
      native.updateContent = wrapped;
      stream.undo = () => {
        if (native.updateContent !== wrapped) return;
        if (hadOwn) native.updateContent = original;
        else delete (native as Partial<Native>).updateContent;
        original.call(native, native.lastMessage, native.isStreaming);
      };
    }
    for (const [, block] of ready) {
      const { group, tool } = block.target!;
      if (!group.children.includes(tool)) continue;
      // Commentary already has a plain-text presentation. The slice is a render-only component, not a
      // second assistant message, and never takes ownership of the actual streaming assistant.
      const row = {
        get lastMessage() { return { content: block.hidden ? [{ type: "text", text: block.text }] : [] }; },
        contentContainer: { children: [] }, render: () => [], invalidate() {},
      };
      block.row = row;
      group.addCommentary(row as unknown as AssistantMessageComponent, undefined, tool);
    }
    native.updateContent(native.lastMessage, native.isStreaming);
  }

  finish(owner: Component): void {
    const stream = this.streams.get(owner);
    if (!stream) return;
    this.journals.delete(stream.request);
    if (!stream.undo) this.streams.delete(owner);
  }

  removeTool(tool: Component): void {
    for (const [owner, stream] of this.streams) {
      let changed = false;
      for (const [index, block] of stream.blocks) {
        if (block.target?.tool !== tool) continue;
        if (block.row) block.target.group.removeChild(block.row);
        stream.blocks.delete(index);
        changed = true;
      }
      const native = owner as Native;
      if (changed && stream.undo) native.updateContent(native.lastMessage, native.isStreaming);
    }
  }

  clear(): void {
    for (const stream of this.streams.values()) {
      for (const block of stream.blocks.values()) if (block.row) block.target?.group.removeChild(block.row);
      stream.undo?.();
    }
    this.streams.clear();
    this.journals.clear();
  }
}
