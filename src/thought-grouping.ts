import type { Component } from "@earendil-works/pi-tui";
import type { ThemeSource } from "./run-style.js";
import { ThoughtGroup, extractThoughtLines } from "./thought-group.js";

export interface ThoughtChatHost {
  readonly children: Component[];
  addDirect(component: Component): void;
  rawRemove(component: Component): void;
}

/**
 * Coordinates standalone pure-thought AssistantMessageComponents:
 * - 1 standalone thought stays unwrapped directly in chat.
 * - 2+ consecutive pure thoughts wrap into a ThoughtGroup (collapsed by default).
 * - If a tool call follows, pending thoughts are adopted into the new RunGroup.
 * - Empty shells (0 ThoughtLines) are pruned on settlement so `1 thought` never appears.
 */
export class ThoughtGrouping {
  private pending: Array<{ component: Component; timestamp?: number }> = [];
  private active?: ThoughtGroup;
  private readonly groups: ThoughtGroup[] = [];
  private owners = new WeakMap<object, ThoughtGroup>();

  constructor(
    private readonly chat: ThoughtChatHost,
    private readonly theme: ThemeSource,
  ) {}

  get hasGroups(): boolean {
    return this.groups.length > 0;
  }

  visibleGroups(): ThoughtGroup[] {
    return this.groups.filter((group) => group.thoughtLines().length > 1);
  }

  groupedChildren(): Component[] {
    return this.groups.flatMap((group) => group.children);
  }

  record(component: Component, timestamp?: number): void {
    this.pending.push({ component, timestamp });
    if (this.pending.length === 1) {
      this.chat.addDirect(component);
      return;
    }
    if (!this.active) {
      // Multi-thought blocks start collapsed by default (live and history).
      const group = new ThoughtGroup(this.theme, false);
      this.active = group;
      this.groups.push(group);
      const first = this.pending[0].component;
      const idx = this.chat.children.indexOf(first);
      if (idx >= 0) Array.prototype.splice.call(this.chat.children, idx, 1, group);
      else this.chat.addDirect(group);
      group.add(first);
      this.owners.set(first, group);
    }
    this.active.add(component);
    this.owners.set(component, this.active);
  }

  pruneEmptyGroup(tg: ThoughtGroup): void {
    const empties = tg.children.filter((child) => extractThoughtLines(child).length === 0);
    for (const empty of empties) {
      tg.remove(empty);
      this.owners.delete(empty);
      const pIdx = this.pending.findIndex((item) => item.component === empty);
      if (pIdx >= 0) this.pending.splice(pIdx, 1);
    }
    if (tg.count <= 1) {
      const tgChatIdx = this.chat.children.indexOf(tg);
      const remaining = tg.drain();
      for (const child of remaining) this.owners.delete(child);
      if (tgChatIdx >= 0) Array.prototype.splice.call(this.chat.children, tgChatIdx, 1, ...remaining);
      else for (const child of remaining) this.chat.addDirect(child);
      const listIdx = this.groups.indexOf(tg);
      if (listIdx >= 0) this.groups.splice(listIdx, 1);
      if (this.active === tg) this.active = undefined;
    }
  }

  pruneIfEmpty(component: Component): void {
    const tg = this.owners.get(component);
    if (tg) {
      this.pruneEmptyGroup(tg);
      return;
    }
    const pIdx = this.pending.findIndex((item) => item.component === component);
    if (pIdx >= 0) this.pending.splice(pIdx, 1);
  }

  closePending(collapse: boolean): void {
    if (this.active) {
      const tg = this.active;
      this.pruneEmptyGroup(tg);
      if (this.active === tg) {
        if (collapse) tg.setAutoExpanded(false);
        this.active = undefined;
      }
    }
    this.pending.length = 0;
  }

  adoptInto(
    onAdopt: (component: Component, timestamp?: number) => void,
    exclude?: Component,
  ): number {
    if (!this.pending.length) return -1;
    const toAdopt = this.pending.filter((item) => item.component !== exclude);
    if (!toAdopt.length) return -1;
    let insertAt = -1;
    if (this.active) {
      const tg = this.active;
      insertAt = this.chat.children.indexOf(tg);
      this.chat.rawRemove(tg);
      const tgIdx = this.groups.indexOf(tg);
      if (tgIdx >= 0) this.groups.splice(tgIdx, 1);
      for (const child of tg.drain()) this.owners.delete(child);
      this.active = undefined;
      if (exclude && this.pending.some((item) => item.component === exclude)) {
        if (insertAt >= 0) Array.prototype.splice.call(this.chat.children, insertAt, 0, exclude);
        else this.chat.addDirect(exclude);
      }
    } else {
      const first = toAdopt[0].component;
      insertAt = this.chat.children.indexOf(first);
      this.chat.rawRemove(first);
    }
    for (const { component, timestamp } of toAdopt) {
      onAdopt(component, timestamp);
    }
    this.pending.length = 0;
    return insertAt;
  }

  /** Eject a component that gained visible prose or a terminal error/abort notice. Returns true if handled. */
  eject(component: Component): boolean {
    const tg = this.owners.get(component);
    if (tg) {
      tg.remove(component);
      this.owners.delete(component);
      const pIdx = this.pending.findIndex((item) => item.component === component);
      if (pIdx >= 0) this.pending.splice(pIdx, 1);
      const tgChatIdx = this.chat.children.indexOf(tg);
      if (tg.count === 0) {
        if (tgChatIdx >= 0) Array.prototype.splice.call(this.chat.children, tgChatIdx, 1, component);
        else this.chat.addDirect(component);
        const listIdx = this.groups.indexOf(tg);
        if (listIdx >= 0) this.groups.splice(listIdx, 1);
        if (this.active === tg) this.active = undefined;
      } else if (tg.count === 1) {
        const [sole] = tg.drain();
        this.owners.delete(sole);
        if (tgChatIdx >= 0) Array.prototype.splice.call(this.chat.children, tgChatIdx, 1, sole, component);
        else {
          this.chat.addDirect(sole);
          this.chat.addDirect(component);
        }
        const listIdx = this.groups.indexOf(tg);
        if (listIdx >= 0) this.groups.splice(listIdx, 1);
        if (this.active === tg) this.active = undefined;
      } else {
        tg.setAutoExpanded(false);
        if (this.active === tg) this.active = undefined;
        if (tgChatIdx >= 0) Array.prototype.splice.call(this.chat.children, tgChatIdx + 1, 0, component);
        else this.chat.addDirect(component);
      }
      this.pending.length = 0;
      return true;
    }
    const pendingIdx = this.pending.findIndex((item) => item.component === component);
    if (pendingIdx >= 0) {
      this.pending.length = 0;
      return true;
    }
    return false;
  }

  /** Remove a component being removed from chat. Returns true if it was owned by a ThoughtGroup. */
  remove(component: Component): boolean {
    const pIdx = this.pending.findIndex((item) => item.component === component);
    if (pIdx >= 0) this.pending.splice(pIdx, 1);
    const tg = this.owners.get(component);
    if (!tg) return false;
    tg.remove(component);
    this.owners.delete(component);
    const tgChatIdx = this.chat.children.indexOf(tg);
    if (tg.count === 0) {
      if (tgChatIdx >= 0) Array.prototype.splice.call(this.chat.children, tgChatIdx, 1);
      const listIdx = this.groups.indexOf(tg);
      if (listIdx >= 0) this.groups.splice(listIdx, 1);
      if (this.active === tg) this.active = undefined;
    } else if (tg.count === 1) {
      const [sole] = tg.drain();
      this.owners.delete(sole);
      if (tgChatIdx >= 0) Array.prototype.splice.call(this.chat.children, tgChatIdx, 1, sole);
      const listIdx = this.groups.indexOf(tg);
      if (listIdx >= 0) this.groups.splice(listIdx, 1);
      if (this.active === tg) this.active = undefined;
    }
    return true;
  }

  clear(): void {
    for (const group of this.groups) group.drain();
    this.groups.length = 0;
    this.pending.length = 0;
    this.active = undefined;
    this.owners = new WeakMap();
  }
}
