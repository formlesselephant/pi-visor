import { Spacer, type Component } from "@earendil-works/pi-tui";
import { RunGroup } from "./run-group.js";
import { StatusGroup } from "./status-group.js";
import { ThoughtGroup } from "./thought-group.js";

const agySlotSymbol = Symbol("pi.visor.agySlot");
const visorGapSymbol = Symbol("pi.visor.topLevelGap");
type GapSpacer = Spacer & { [visorGapSymbol]?: true };

export const agySlot = (): Component => Object.assign({ render: () => [], invalidate() {} }, { [agySlotSymbol]: true });
export const isVisorGap = (c: Component | undefined): boolean => Boolean(c && (c as GapSpacer)[visorGapSymbol]);

export function isVisorGroup(component: Component | undefined): boolean {
  return (component instanceof RunGroup && component.counts.tools > 0) ||
    (component instanceof ThoughtGroup && component.thoughtLines().length > 0) ||
    (component instanceof StatusGroup && component.lineCount > 0);
}

export function isVisiblyEmptyTopLevel(component: Component): boolean {
  if ((component as { [agySlotSymbol]?: boolean })[agySlotSymbol]) return true;
  if (component instanceof RunGroup && component.counts.tools === 0) return true;
  if (component instanceof ThoughtGroup && component.thoughtLines().length === 0) return true;
  if (component instanceof StatusGroup && component.lineCount === 0) return true;
  if (component.constructor?.name === "Spacer") {
    const lines = (component as { lines?: unknown }).lines;
    return typeof lines === "number" && lines <= 0;
  }
  if (component.constructor?.name === "AssistantMessageComponent") {
    const inner = (component as { contentContainer?: { children?: Component[] } }).contentContainer?.children;
    if (!Array.isArray(inner) || inner.length === 0) return true;
    return inner.every((child) => child.constructor?.name === "Spacer");
  }
  return false;
}

export function isGrayBox(component: Component): boolean {
  const cName = component.constructor?.name;
  if (
    cName === "UserMessageComponent" ||
    cName === "CompactionSummaryMessageComponent" ||
    cName === "BranchSummaryMessageComponent" ||
    cName === "CompactedHistoryNoticeComponent"
  ) return true;
  if (cName === "CustomMessageComponent") {
    const custom = (component as { customComponent?: Component }).customComponent;
    return custom ? isGrayBox(custom) : true;
  }
  if (cName === "Box") {
    const padY = (component as { paddingY?: unknown }).paddingY;
    return typeof padY === "number" && padY > 0;
  }
  return false;
}

/**
 * Top-level transcript spacing rule (inside RunGroup tool lists stays untouched):
 * - Visor groups (RunGroup / ThoughtGroup / StatusGroup) and AssistantMessageComponents that begin
 *   with a standalone ThoughtLine directly below a native gray box (user prompt, compaction/branch
 *   summary, default custom box): tight (0 blank rows).
 * - Plain prose AssistantMessageComponent (no tools, no leading thought): always keeps its native
 *   leading Spacer(1) so prose directly below a gray box retains 1 blank separator row.
 * - Otherwise (after Thought, Commentary, Markdown, another tool bar, etc.): exactly 1 blank row.
 * Uses real Spacer(1) gap children and toggles native leading Spacer.lines (0/1) so Container.handleMouse stays aligned.
 */
export class TopLevelSpacing {
  private readonly suppressedLeadingSpacers = new WeakSet<Spacer>();

  sync(children: Component[]): void {
    if (!Array.isArray(children)) return;
    let i = 0;
    let prev: Component | undefined;
    while (i < children.length) {
      const child = children[i];
      if (isVisorGap(child)) {
        const next = children[i + 1];
        const keep = Boolean(
          prev &&
          !isGrayBox(prev) &&
          prev.constructor?.name !== "Spacer" &&
          isVisorGroup(next),
        );
        if (!keep) {
          Array.prototype.splice.call(children, i, 1);
          continue;
        }
        i++;
        continue;
      }
      if (isVisiblyEmptyTopLevel(child)) {
        i++;
        continue;
      }
      if (isVisorGroup(child)) {
        const prevChild = children[i - 1];
        const needsGap = Boolean(prev && !isGrayBox(prev) && prev.constructor?.name !== "Spacer");
        if (needsGap && !isVisorGap(prevChild)) {
          const gap = new Spacer(1) as GapSpacer;
          gap[visorGapSymbol] = true;
          Array.prototype.splice.call(children, i, 0, gap);
          i++;
        } else if (!needsGap && isVisorGap(prevChild)) {
          Array.prototype.splice.call(children, i - 1, 1);
          i--;
        }
      } else if (child.constructor?.name === "AssistantMessageComponent") {
        const inner = (child as { contentContainer?: { children?: Component[] } }).contentContainer?.children;
        const firstInner = inner?.[0];
        if (firstInner?.constructor?.name === "Spacer") {
          const spacer = firstInner as Spacer;
          const spacerLines = firstInner as unknown as { lines: number };
          const firstContent = inner?.find((c) => c.constructor?.name !== "Spacer");
          const startsWithThought = Boolean((firstContent as { __visorThoughtLine?: boolean } | undefined)?.__visorThoughtLine);
          if (prev && isGrayBox(prev) && startsWithThought) {
            if (spacerLines.lines !== 0) {
              spacerLines.lines = 0;
              this.suppressedLeadingSpacers.add(spacer);
            }
          } else if (this.suppressedLeadingSpacers.has(spacer)) {
            spacerLines.lines = 1;
            this.suppressedLeadingSpacers.delete(spacer);
          }
        }
      }
      prev = child;
      i++;
    }
  }

  restore(children: Component[]): void {
    if (!Array.isArray(children)) return;
    for (let i = children.length - 1; i >= 0; i--) {
      const child = children[i];
      if (isVisorGap(child)) {
        Array.prototype.splice.call(children, i, 1);
        continue;
      }
      if (child.constructor?.name === "AssistantMessageComponent") {
        const firstInner = (child as { contentContainer?: { children?: Component[] } }).contentContainer?.children?.[0];
        if (firstInner?.constructor?.name === "Spacer" && this.suppressedLeadingSpacers.has(firstInner as Spacer)) {
          (firstInner as unknown as { lines: number }).lines = 1;
          this.suppressedLeadingSpacers.delete(firstInner as Spacer);
        }
      }
    }
  }
}
