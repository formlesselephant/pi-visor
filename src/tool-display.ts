import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { ToolExecutionComponent } from "@earendil-works/pi-coding-agent";
import { Text, truncateToWidth, wrapTextWithAnsi, type Component } from "@earendil-works/pi-tui";
import { timingParts, type RecordedTiming } from "./run-style.js";
import { compactResult, extractToolText, formatDurShort, formatTime, notifyOnce, stripAnsi } from "./format.js";
import { formatToolDisplayName, toolArgSummary } from "./tool-args.js";

// ── Tool display ─────────────────────────────────────────────────────────────
// Native rendering is opt-out. Add an exclusion only with a documented reason;
// exclusions take precedence over PASSTHROUGH and have no user-facing setting.
export const EXCLUDED = new Set<string>();

const ERROR_TAIL_THRESHOLD = 12;
const ERROR_TAIL_LINES = 10;
const BODY_INDENT = "  ";

function indentBody(lines: string[]): string[] {
  return lines.map((line) => (line ? BODY_INDENT + line : line));
}

export type CallRenderer = (args: unknown, theme: unknown, context: unknown) => unknown;
export type ResultRenderer = (result: unknown, options: unknown, theme: unknown, context: unknown) => unknown;

/** D10 is opt-in per component; flat AWE-1 renderers never see this state. Defined in tool-view.ts. */
import { describeGroupOutcome, groupFooter, groupToolPhase, settledDuration, unsettledFooter, type GroupToolPresentation } from "./tool-view.js";
export type { GroupToolPresentation } from "./tool-view.js";
const groupedTools = new WeakMap<object, GroupToolPresentation>();
export function setGroupedToolPresentation(component: object, presentation?: GroupToolPresentation): void {
  if (presentation) groupedTools.set(component, presentation);
  else groupedTools.delete(component);
}

type ThemeLike = { fg(c: string, s: string): string; bold(s: string): string };
type CallContextLike = {
  state?: Record<string, unknown>;
  executionStarted?: boolean;
  expanded?: boolean;
  isPartial?: boolean;
  isError?: boolean;
};

function formatGroupCallLine(
  name: string,
  args: unknown,
  theme: unknown,
  context: unknown,
  presentation?: GroupToolPresentation,
): string {
  const t = theme as ThemeLike;
  const phase = groupToolPhase(context, presentation);
  const dotChar = phase === "failed" ? "✗" : "●";
  const dotColor = phase === "running" || phase === "pending" ? "text" : "dim";
  const displayName = formatToolDisplayName(name);
  const summary = toolArgSummary(name, (args as Record<string, unknown>) ?? {});
  const head = `${t.fg(dotColor, dotChar)} ${t.fg("text", t.bold(displayName))}`;
  return summary ? `${head}${t.fg("muted", `(${summary})`)}` : head;
}

function groupedResult(
  result: unknown, options: unknown, theme: unknown, context: unknown,
  presentation: GroupToolPresentation, body: (width: number, isError: boolean) => string[],
): Component {
  const expanded = !!(options as { expanded?: boolean })?.expanded;
  const ctx = context as { isError?: boolean; isPartial?: boolean };
  const isPartial = Boolean(ctx?.isPartial || (options as { isPartial?: boolean })?.isPartial);
  const isError = Boolean(ctx?.isError && !presentation.stopped);
  // Freeze live duration at the settled renderer invocation, not a later draw.
  // Partial/streaming results stay dynamic so repaint ticks advance the elapsed clock.
  const settledFooter = isPartial ? undefined : groupFooter(result, context, theme, presentation);
  return {
    render(width) {
      const footerLine = settledFooter ?? groupFooter(result, context, theme, presentation);
      if (!expanded) {
        presentation.errorTruncated = false;
        return wrapTextWithAnsi(footerLine, width);
      }
      const bodyWidth = Math.max(1, width - BODY_INDENT.length);
      const lines = body(bodyWidth, isError);
      while (lines.length && !stripAnsi(lines[lines.length - 1]).trim()) lines.pop();
      if (isError && presentation.errorFocus && lines.length > ERROR_TAIL_THRESHOLD) {
        presentation.errorTruncated = true;
        const tail = lines.slice(-ERROR_TAIL_LINES);
        const note = `last ${tail.length}/${lines.length} lines (click for all)`;
        const footer = groupFooter(result, context, theme, presentation, note);
        return [...wrapTextWithAnsi(footer, width), ...indentBody(tail)];
      }
      presentation.errorTruncated = false;
      return [...wrapTextWithAnsi(footerLine, width), ...indentBody(lines)];
    },
    invalidate() {},
  };
}

/** The shared fallback footer for ungrouped blocks. */
export function collapsedBlock(
  t: { fg: (c: string, s: string) => string },
  result: unknown,
  text: string,
  startedAt: number | undefined,
  dur: string,
): unknown {
  const lines = text ? text.split("\n") : [];
  const lineCount = lines.filter((l) => l.trim()).length || lines.length;
  const ts = formatTime(startedAt);
  const suffix = (ts ? t.fg("dim", ` · ${ts}`) : "") + (dur ? t.fg("muted", ` · ${dur}`) : "");
  if (!text) return new Text(t.fg("muted", "  Done") + suffix, 0, 0);
  const what = compactResult(result, text) ?? `${lineCount} line${lineCount === 1 ? "" : "s"}`;
  return new Text(t.fg("muted", `  ${what}`) + suffix, 0, 0);
}

export function createCallRenderer(name: string, presentation?: GroupToolPresentation): CallRenderer {
  return (args: unknown, theme: unknown, context: unknown) => {
    const t = theme as ThemeLike;
    const ctx = context as CallContextLike | undefined;
    if (ctx?.executionStarted === true && ctx.state && typeof ctx.state.startedAt !== "number") {
      ctx.state.startedAt = Date.now();
    }
    if (!presentation) {
      const summary = toolArgSummary(name, (args as Record<string, unknown>) ?? {});
      let line = t.fg("text", t.bold(formatToolDisplayName(name)));
      if (summary) line += t.fg("muted", `(${summary})`);
      return new Text(line, 0, 0);
    }
    presentation.toolName = name;
    presentation.callHeader = () => formatGroupCallLine(name, args, theme, context, presentation);
    presentation.callBody = () => [];
    return {
      render(width: number) {
        const line = presentation.callHeader!(width);
        return [
          truncateToWidth(line, width, "…"),
          ...(!presentation.hasResult ? [unsettledFooter(theme, context, presentation)] : []),
        ];
      },
      invalidate() {},
    };
  };
}

export function createResultRenderer(presentation?: GroupToolPresentation): ResultRenderer {
  return (result: unknown, options: unknown, theme: unknown, context: unknown) => {
    const t = theme as { fg: (c: string, s: string) => string };
    const opts = options as { expanded?: boolean; isPartial?: boolean };
    const ctx = context as { state?: Record<string, unknown> } | undefined;
    if (presentation) {
      return groupedResult(result, options, theme, context, presentation, (width, isError) =>
        wrapTextWithAnsi(extractToolText(result).split("\n").map((l) => t.fg(isError ? "error" : "muted", l)).join("\n"), width));
    }
    if (opts?.isPartial) return new Text(t.fg("warning", "…"), 0, 0);
    const startedAt = ctx?.state?.startedAt as number | undefined;
    const dur = settledDuration(ctx, startedAt);
    const text = extractToolText(result);
    if (!opts?.expanded) return collapsedBlock(t, result, text, startedAt, dur);
    const ts = formatTime(startedAt);
    const isError = Boolean((context as { isError?: boolean } | undefined)?.isError || (result as { isError?: boolean } | undefined)?.isError);
    const body = (text ? text.split("\n") : []).map((l) => (l ? BODY_INDENT + t.fg(isError ? "error" : "dim", l) : "")).join("\n");
    const footer = ts ? t.fg("dim", `\n— ${ts}`) + (dur ? t.fg("muted", ` • ${dur}`) : "") : "";
    return new Text(body + footer, 0, 0);
  };
}

// Tools whose Pi-native rendering is worth keeping (edit/write diffs, read previews).
// We own the collapsed footer + expand policy; Pi keeps the call line and expanded body.
export const PASSTHROUGH = new Set(["read", "edit", "write", "ls", "find"]);

/**
 * Passthrough: Pi keeps the call line and the expanded body (edit/write diffs,
 * read previews), we own the collapsed state and the footer. `orig` is whatever
 * Pi itself resolved from the component's toolDefinition. Pi 0.99's edit renderer
 * also updates the native call component with the settled diff, even while our
 * result is collapsed. Preserve native lastComponent identities across wrappers.
 */
const nativeComponent = Symbol("visorNativeComponent");
type WrappedComponent = Component & { [nativeComponent]?: Component };

function nativeContext(context: unknown): unknown {
  const ctx = context as { lastComponent?: WrappedComponent } | undefined;
  if (!ctx) return context;
  return { ...ctx, lastComponent: ctx.lastComponent?.[nativeComponent] ?? ctx.lastComponent };
}

function keepNative<T extends object>(component: T, native: unknown): T {
  if (native && typeof (native as Component).render === "function") {
    (component as WrappedComponent)[nativeComponent] = native as Component;
  }
  return component;
}

export function createPassthroughResultRenderer(orig: ResultRenderer | undefined, presentation?: GroupToolPresentation): ResultRenderer {
  return (result: unknown, options: unknown, theme: unknown, context: unknown) => {
    const t = theme as { fg: (c: string, s: string) => string };
    const opts = options as { expanded?: boolean; isPartial?: boolean };
    const ctx = context as { state?: Record<string, unknown> } | undefined;
    if (opts?.isPartial && !presentation) return new Text(t.fg("warning", "…"), 0, 0);
    const startedAt = ctx?.state?.startedAt as number | undefined;
    const dur = settledDuration(ctx, startedAt);
    const origOut = (() => {
      try { return orig ? orig(result, options, theme, nativeContext(context)) : undefined; } catch { return undefined; }
    })();
    if (presentation) {
      return keepNative(groupedResult(result, options, theme, context, presentation, (width, isError) => {
        const callBody = presentation.callBody?.(width) ?? [];
        let resultBody = (origOut as Component | undefined)?.render(width) ?? [];
        if (resultBody.every((line) => !stripAnsi(line).trim())) {
          resultBody = wrapTextWithAnsi(t.fg(isError ? "error" : "dim", extractToolText(result)), width);
        }
        return [...callBody, ...resultBody];
      }), origOut);
    }
    if (!opts?.expanded) {
      return keepNative(collapsedBlock(t, result, extractToolText(result), startedAt, dur) as object, origOut);
    }

    const ts = formatTime(startedAt);
    const timing = [ts && t.fg("dim", ts), dur && t.fg("muted", dur)].filter(Boolean).join(" • ");
    const footer = timing ? [t.fg("dim", "— ") + timing] : [];
    const rawBody = () => (extractToolText(result) || "").split("\n").map((l) => (l ? BODY_INDENT + t.fg("dim", l) : ""));
    if (!origOut || typeof (origOut as { render?: unknown }).render !== "function") {
      return new Text([...rawBody(), ...footer].join("\n"), 0, 0);
    }
    return keepNative({
      render: (width: number) => {
        let lines: string[] = [];
        try { lines = (origOut as { render: (w: number) => string[] }).render(Math.max(1, width - BODY_INDENT.length)) ?? []; } catch {}
        // Pi 0.99's edit diff and write content live in the CALL component, so
        // the native result can legitimately be empty. Substitute raw text when the
        // expansion would otherwise be empty, so we never hide the output.
        if (lines.every((l) => !stripAnsi(l).trim())) lines = rawBody();
        else lines = indentBody(lines);
        return [...lines, ...footer];
      },
      invalidate() { try { (origOut as { invalidate?: () => void }).invalidate?.(); } catch {} },
    }, origOut);
  };
}

/**
 * Start the clock only after Pi marks a live execution as started. Rebuilt
 * transcript components never receive that mark, so they must not invent a
 * resume clock or duration. Passthrough calls need the same timing guard.
 */
export function withTiming(
  orig: CallRenderer | undefined,
  selfShell = false,
  presentation?: GroupToolPresentation,
  toolName?: string,
): CallRenderer | undefined {
  if (!orig) return orig;
  return (args: unknown, theme: unknown, context: unknown) => {
    const ctx = context as CallContextLike | undefined;
    if (ctx?.executionStarted === true && ctx.state && typeof ctx.state.startedAt !== "number") {
      ctx.state.startedAt = Date.now();
    }
    const native = orig(args, theme, nativeContext(context)) as Component;
    const nativeLines = (width: number) => {
      const children = (native as Component & { children?: Component[] }).children;
      return selfShell && Array.isArray(children) ? children.flatMap((child) => child.render(width)) : native.render(width);
    };
    if (presentation) {
      if (toolName) presentation.toolName = toolName;
      const n = native as Component & { text?: string; children?: Array<{ text?: string }> };
      const nativeHeader = (width: number) => (n.text ?? n.children?.[0]?.text)?.split("\n")[0]
        ?? nativeLines(width).find((line) => stripAnsi(line).trim()) ?? "";
      presentation.callHeader = (width) =>
        toolName ? formatGroupCallLine(toolName, args, theme, context, presentation) : nativeHeader(width);
      presentation.callBody = (width) => {
        const lines = nativeLines(width).slice(wrapTextWithAnsi(nativeHeader(width), width).length);
        while (lines.length && !stripAnsi(lines[0]).trim()) lines.shift();
        while (lines.length && !stripAnsi(lines.at(-1)!).trim()) lines.pop();
        return lines;
      };
    }
    return keepNative({
      render(width: number) {
        // Edit owns a Box in Pi 0.99's self shell. Visor supplies the outer frame,
        // so render its children without adding a second frame or padding.
        if (presentation) {
          const header = presentation.callHeader!(width);
          return [
            truncateToWidth(header, width, "…"),
            ...(!presentation.hasResult
              ? [
                  unsettledFooter(theme, context, presentation),
                  ...(ctx?.expanded ? indentBody(presentation.callBody!(Math.max(1, width - BODY_INDENT.length))) : []),
                ]
              : []),
          ];
        }
        const lines = nativeLines(width);
        return ctx?.expanded ? lines : lines.filter((line) => stripAnsi(line).trim()).slice(0, 1);
      },
      invalidate() { native.invalidate?.(); },
    }, native);
  };
}

// ── Deterministic tool decoration — ToolExecutionComponent choke point ────────
//
// Why here and not at the tool registry:
//
//   Every transcript block is a ToolExecutionComponent. It asks itself three
//   questions while drawing — hasRendererDefinition(), getCallRenderer(),
//   getResultRenderer() — which resolve toolDefinition's renderers in Pi 0.99.
//   Wrapping the component's methods sits downstream of every source of tool
//   definitions: built-ins, extension tools and MCP tools alike.
//
//   The registry is the wrong place. `_toolDefinitions` and `_toolRegistry` are
//   rebuilt on every refresh, so anything captured there goes stale, and
//   registration order is a race. The component asks per render, so there is
//   nothing to miss and nothing to keep in sync.
//
//   It also gives passthrough tools something the registry cannot: the ORIGINAL
//   resolved renderer, `origGetResult.call(this)`, together with the native call
//   renderer. On Pi 0.99 these carry read previews and edit/write bodies.
//
// The patch must be installed before the first component is constructed, because
// the constructor calls getRenderShell() to pick its container. Extension load
// happens long before the first turn, so that holds.

/** Tools whose rendering this extension owns end to end. */
export function ownsTool(name: string): boolean {
  return !EXCLUDED.has(name);
}

const PATCHED_METHODS = ["hasRendererDefinition", "getRenderShell", "getCallRenderer", "getResultRenderer"] as const;
const ORIGINALS = "__visorToolOriginals";
let restoreComponentPatch: (() => void) | undefined;

function restoreToolOriginals(proto: Record<string, unknown>): void {
  const originals = proto[ORIGINALS] as Record<string, unknown> | undefined;
  if (originals) for (const method of PATCHED_METHODS) proto[method] = originals[method];
  delete proto[ORIGINALS];
  delete proto.__visorToolDisplay;
}

/** Undo this module's prototype patch. Safe to call twice; a later owner's patch is left alone. */
export function unpatchToolExecutionComponent(): void {
  restoreComponentPatch?.();
  restoreComponentPatch = undefined;
}

export function patchToolExecutionComponent(): boolean {
  if (restoreComponentPatch) return true;
  const proto = (ToolExecutionComponent as unknown as { prototype?: Record<string, unknown> })?.prototype;
  if (!proto) return false;
  // A reload leaves the previous module's patch (and its stale closures) on the prototype: unwrap it first.
  if (proto.__visorToolDisplay) restoreToolOriginals(proto);

  const snapshot = Object.fromEntries(PATCHED_METHODS.map((method) => [method, proto[method]]));
  const origHasRenderer = proto.hasRendererDefinition as () => boolean;
  const origGetCall = proto.getCallRenderer as () => CallRenderer | undefined;
  const origGetResult = proto.getResultRenderer as () => ResultRenderer | undefined;
  const origGetShell = proto.getRenderShell as () => string;
  if (
    typeof origHasRenderer !== "function" ||
    typeof origGetCall !== "function" ||
    typeof origGetResult !== "function" ||
    typeof origGetShell !== "function"
  ) {
    return false;
  }

  type Self = { toolName: string; result?: unknown };

  // Owned tools always take the renderer path, never the raw formatToolExecution()
  // text dump — that fallback is what printed MCP results as raw JSON.
  proto.hasRendererDefinition = function (this: Self) {
    return ownsTool(this.toolName) || origHasRenderer.call(this);
  };

  // Uniform framing for owned blocks. A tool asking for the "self" shell would
  // otherwise skip the Box, and the constructor and updateDisplay would disagree
  // about which container holds the content.
  proto.getRenderShell = function (this: Self) {
    return ownsTool(this.toolName) ? "default" : origGetShell.call(this);
  };

  proto.getCallRenderer = function (this: Self) {
    if (!ownsTool(this.toolName)) return origGetCall.call(this);
    const presentation = groupedTools.get(this);
    if (presentation) presentation.hasResult = this.result !== undefined;
    if (PASSTHROUGH.has(this.toolName)) {
      return withTiming(origGetCall.call(this), origGetShell.call(this) === "self", presentation, this.toolName)
        ?? createCallRenderer(this.toolName, presentation);
    }
    return createCallRenderer(this.toolName, presentation);
  };

  proto.getResultRenderer = function (this: Self) {
    if (!ownsTool(this.toolName)) return origGetResult.call(this);
    const presentation = groupedTools.get(this);
    if (PASSTHROUGH.has(this.toolName)) return createPassthroughResultRenderer(origGetResult.call(this), presentation);
    return createResultRenderer(presentation);
  };

  const installed = Object.fromEntries(PATCHED_METHODS.map((method) => [method, proto[method]]));
  proto[ORIGINALS] = snapshot;
  proto.__visorToolDisplay = true;
  restoreComponentPatch = () => {
    // Only unwind while our wrappers are still the outermost ones.
    if (PATCHED_METHODS.every((method) => proto[method] === installed[method])) restoreToolOriginals(proto);
  };
  return true;
}

export class ToolDisplay {
  install(pi: ExtensionAPI): void {
    let patched = false;
    try {
      patched = patchToolExecutionComponent();
    } catch (e) {
      void e;
    }
    if (!patched) {
      // Loud, not silent. A no-op here means every block falls back to Pi-native
      // rendering, which is exactly the failure this design replaced.
      notifyOnce(
        null,
        new Set<string>(),
        "tool-display-failed",
        "pi-visor: could not patch ToolExecutionComponent — tool blocks will render Pi-native",
        "error",
      );
    }
    void pi;
  }
}
