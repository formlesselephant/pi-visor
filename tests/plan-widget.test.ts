import test from "node:test";
import assert from "node:assert/strict";
import { stripTerminalSequences, visibleWidth, type TuiMouseEvent } from "@earendil-works/pi-tui";
import {
  PLAN_EVENT_CHANNEL,
  PLAN_TOOL_NAME,
  PLAN_WIDGET_KEY,
  PlanStore,
  PlanWidget,
  PlanWidgetComponent,
  planStats,
  type PlanState,
} from "../src/plan-widget.js";
import { toolArgSummary } from "../src/tool-args.js";
import type { RunTheme } from "../src/run-style.js";

const taggedTheme: RunTheme = {
  fg: (color, text) => `<fg:${color}>${text}</fg:${color}>`,
  bg: (color, text) => `<bg:${color}>${text}</bg:${color}>`,
  bold: (text) => `<b>${text}</b>`,
};

const plainTheme: RunTheme = {
  fg: (_color, text) => text,
  bg: (_color, text) => text,
  bold: (text) => text,
};

function clickAt(x: number, y: number, width: number, height: number, button: "left" | "right" = "left"): TuiMouseEvent {
  return {
    type: "click",
    button,
    x,
    y,
    screenX: x,
    screenY: y,
    width,
    height,
    shift: false,
    alt: false,
    ctrl: false,
  } as unknown as TuiMouseEvent;
}

function wheelAt(x: number, y: number, width: number, height: number, wheelDelta: number): TuiMouseEvent {
  return {
    type: "wheel",
    button: "none",
    x,
    y,
    screenX: x,
    screenY: y,
    width,
    height,
    shift: false,
    alt: false,
    ctrl: false,
    wheelDelta,
  } as unknown as TuiMouseEvent;
}

test("all 5 step statuses use exact glyphs and semantic theme colors", () => {
  const store = new PlanStore();
  const res = store.apply({
    steps: [
      { title: "Done step", status: "completed" },
      { title: "Active step", status: "in_progress" },
      { title: "Todo step", status: "pending" },
      { title: "Broken step", status: "failed" },
      { title: "Skipped step", status: "skipped" },
    ],
  });
  assert.equal(res.ok, true);
  assert.deepEqual(planStats(store.state!.steps), {
    completed: 1,
    failed: 1,
    inProgress: 1,
    skipped: 1,
    total: 4,
  });

  const widget = new PlanWidgetComponent(store, () => taggedTheme, () => {});
  // Use a wide width so pseudo-tags like `<fg:dim>` (non-zero printable width) never trigger artificial wrapping.
  const lines = widget.render(300);
  // 1 top border + 5 steps + 1 bottom border (transparent box, no bg fill)
  assert.equal(lines.length, 7);
  for (const line of lines) assert.equal(line.includes("<bg:"), false, "must not apply background fill");
  assert.match(lines[0], /^<fg:borderMuted>╭<\/fg:borderMuted> <fg:accent>▾<\/fg:accent> <fg:text><b>Plan<\/b><\/fg:text> <fg:borderMuted>─+<\/fg:borderMuted> <fg:muted>1\/4<\/fg:muted><fg:muted> · <\/fg:muted><fg:error>1 failed<\/fg:error> <fg:borderMuted>╮<\/fg:borderMuted>$/);
  assert.match(lines[1], /^<fg:borderMuted>│<\/fg:borderMuted> <fg:dim>●<\/fg:dim> <fg:dim>Done step<\/fg:dim>\s+ <fg:borderMuted>│<\/fg:borderMuted>$/);
  assert.match(lines[2], /^<fg:borderMuted>│<\/fg:borderMuted> <fg:text>●<\/fg:text> <fg:text><b>Active step<\/b><\/fg:text>\s+ <fg:borderMuted>│<\/fg:borderMuted>$/);
  assert.match(lines[3], /^<fg:borderMuted>│<\/fg:borderMuted> <fg:dim>○<\/fg:dim> <fg:muted>Todo step<\/fg:muted>\s+ <fg:borderMuted>│<\/fg:borderMuted>$/);
  assert.match(lines[4], /^<fg:borderMuted>│<\/fg:borderMuted> <fg:error>✗<\/fg:error> <fg:error>Broken step<\/fg:error>\s+ <fg:borderMuted>│<\/fg:borderMuted>$/);
  assert.match(lines[5], /^<fg:borderMuted>│<\/fg:borderMuted> <fg:dim>–<\/fg:dim> <fg:dim>Skipped step<\/fg:dim>\s+ <fg:borderMuted>│<\/fg:borderMuted>$/);
  assert.match(lines[6], /^<fg:borderMuted>╰─+╯<\/fg:borderMuted>$/);
});

test("expanded rounded transparent box and collapsed single borderless line keep exact column alignment", () => {
  const store = new PlanStore();
  store.apply({
    steps: [
      { title: "核交稿凭据，读报告", status: "completed" },
      { title: "逐条核实并修改", status: "in_progress" },
    ],
  });
  const widget = new PlanWidgetComponent(store, () => plainTheme, () => {});
  const expanded = widget.render(48);
  assert.equal(expanded.length, 4);
  assert.equal(expanded[0].startsWith("╭ ▾ Plan "), true);
  assert.equal(expanded[0].endsWith(" 1/2 ╮"), true);
  assert.equal(expanded[0].indexOf("▾"), 2);
  assert.equal(expanded[0].indexOf("Plan"), 4);
  assert.equal(expanded[1].indexOf("│"), 0);
  assert.equal(expanded[1].indexOf("●"), 2);
  assert.equal(expanded[1].indexOf("核交稿凭据"), 4);
  assert.equal(expanded[1].endsWith(" │"), true);
  assert.equal(expanded[2].indexOf("│"), 0);
  assert.equal(expanded[2].indexOf("●"), 2);
  assert.equal(expanded[2].indexOf("逐条核实"), 4);
  assert.equal(expanded[2].endsWith(" │"), true);
  assert.equal(expanded[3], `╰${"─".repeat(46)}╯`);
  for (let i = 0; i < expanded.length; i++) {
    assert.equal(visibleWidth(expanded[i]), 48);
  }

  store.collapse();
  const collapsed = widget.render(48);
  assert.equal(collapsed.length, 1);
  assert.equal(collapsed[0].indexOf("▸"), 0);
  assert.equal(collapsed[0].indexOf("Plan"), 2);
  assert.match(collapsed[0], /^▸ Plan · 1\/2\s+$/);
  assert.equal(visibleWidth(collapsed[0]), 48);
  for (const ch of ["╭", "╮", "╰", "╯", "│", "─"]) {
    assert.equal(collapsed[0].includes(ch), false, `collapsed line must not contain ${ch}`);
  }
});

test("narrow terminals and CJK wrap multi-line without truncation", () => {
  const store = new PlanStore();
  const longStep = "逐条核实所有检查项并完成最终修改与验证";
  store.apply({
    title: "验收检查清单",
    steps: [{ title: longStep, status: "in_progress" }],
  });
  const widget = new PlanWidgetComponent(store, () => plainTheme, () => {});
  const width = 24;
  const lines = widget.render(width);
  assert.ok(lines.length >= 4, "expected top border + wrapped step lines + bottom border on narrow terminal");
  for (const [idx, line] of lines.entries()) {
    assert.equal(visibleWidth(line), width, `line ${idx} width ${visibleWidth(line)} != ${width}: "${line}"`);
    if (idx > 0 && idx < lines.length - 1) {
      assert.equal(line.includes("…"), false, "step lines must wrap instead of truncating");
    }
  }
  assert.match(lines[0], /^╭ ▾ Plan.* 0\/1 ╮$/);
  assert.equal(lines[lines.length - 1], `╰${"─".repeat(width - 2)}╯`);
  const stepLines = lines.slice(1, -1);
  const bodyJoined = stepLines
    .map((line) =>
      stripTerminalSequences(line)
        .replace(/^│   /, "")
        .replace(/^│ ● /, "")
        .replace(/ │$/, "")
        .trim(),
    )
    .join("");
  assert.equal(bodyJoined, longStep);
  // Every wrapped step line keeps box borders at col 0 / width-1 and aligns text at col 4.
  for (let i = 0; i < stepLines.length; i++) {
    assert.equal(stepLines[i].startsWith(i === 0 ? "│ ● " : "│   "), true);
    assert.equal(stepLines[i].endsWith(" │"), true);
  }
});

test("settlement auto-collapses clean runs, keeps failed open, and marks aborted cancelled", () => {
  const store = new PlanStore();
  store.apply({
    steps: [
      { title: "Step A", status: "completed" },
      { title: "Step B", status: "completed" },
      { title: "Step C", status: "skipped" },
    ],
  });
  store.settle(false);
  assert.equal(store.state!.outcome, "completed");
  assert.equal(store.state!.expanded, false);
  const widget = new PlanWidgetComponent(store, () => plainTheme, () => {});
  assert.match(widget.render(48)[0], /^▸ Plan · 2\/2 completed\s+$/);

  // Next user message keeps settled (auto-collapsed) plan visible
  assert.equal(store.onUserMessage(), false);
  assert.ok(store.state);
  assert.equal(store.state.expanded, false);
  assert.match(widget.render(48)[0], /^▸ Plan · 2\/2 completed\s+$/);

  // Partial completion on settle shows paused and stays expanded by default
  store.apply({
    steps: [
      { title: "Done", status: "completed" },
      { title: "Still going", status: "in_progress" },
    ],
  });
  store.settle(false);
  assert.equal(store.state!.expanded, true);
  assert.match(widget.render(48)[0], /^╭ ▾ Plan ─+ 1\/2 · paused ╮$/);

  // Manual collapse is respected when settling as paused
  store.apply({
    steps: [
      { title: "Done", status: "completed" },
      { title: "Still going", status: "in_progress" },
    ],
  });
  store.toggle();
  store.settle(false);
  assert.equal(store.state!.expanded, false);
  assert.match(widget.render(48)[0], /^▸ Plan · 1\/2 · paused\s+$/);

  // Failed plan stays open on settle
  store.apply({
    steps: [
      { title: "Build", status: "completed" },
      { title: "Tests", status: "failed" },
    ],
  });
  store.settle(false);
  assert.equal(store.state!.expanded, true);
  assert.match(widget.render(48)[0], /^╭ ▾ Plan ─+ 1\/2 · 1 failed ╮$/);

  // Active plan survives user message (steering / follow-up)
  store.apply({
    steps: [
      { title: "Read", status: "completed" },
      { title: "Edit", status: "in_progress" },
    ],
  });
  assert.equal(store.onUserMessage(), false);
  assert.ok(store.state);

  // Aborted plan does not fake completed
  store.settle(true);
  const cancelledState = store.state as PlanState | null;
  assert.ok(cancelledState);
  assert.equal(cancelledState.outcome, "cancelled");
  assert.equal(cancelledState.expanded, false);
  assert.match(widget.render(48)[0], /^▸ Plan · 1\/2 · cancelled\s+$/);

  // All-skipped plan shows 0/0
  store.apply({ steps: [{ title: "Skip me", status: "skipped" }] });
  assert.match(widget.render(48)[0], /^╭ ▾ Plan ─+ 0\/0 ╮$/);
});

test("mouse clicks toggle anywhere inside the rendered plan area and ignore right clicks and out-of-bounds", () => {
  const store = new PlanStore();
  store.apply({
    steps: [
      { title: "One", status: "completed" },
      { title: "Two", status: "pending" },
    ],
  });
  let renders = 0;
  const widget = new PlanWidgetComponent(store, () => plainTheme, () => { renders++; });
  const lines = widget.render(40);
  const height = lines.length; // 4 (top border + 2 steps + bottom border)
  assert.equal(height, 4);

  // Right clicks and out-of-bounds clicks are ignored
  assert.equal(widget.handleMouse(clickAt(2, 0, 40, height, "right")), undefined);
  assert.equal(widget.handleMouse(clickAt(4, 1, 40, height, "right")), undefined);
  assert.equal(widget.handleMouse(clickAt(40, 0, 40, height)), undefined);
  assert.equal(widget.handleMouse(clickAt(0, height, 40, height)), undefined);
  assert.equal(renders, 0);

  // Clicking the right edge of the top border collapses
  assert.equal(widget.handleMouse(clickAt(39, 0, 40, height))?.handled, true);
  assert.equal(store.state!.expanded, false);
  assert.equal(renders, 1);

  // Clicking anywhere on the collapsed row (including col 0 and right edge) re-expands
  const collapsedHeight = widget.render(40).length;
  assert.equal(collapsedHeight, 1);
  assert.equal(widget.handleMouse(clickAt(39, 0, 40, collapsedHeight))?.handled, true);
  assert.equal(store.state!.expanded, true);
  assert.equal(renders, 2);

  // Clicking a step row (row 1) collapses
  const reExpandedHeight = widget.render(40).length;
  assert.equal(widget.handleMouse(clickAt(4, 1, 40, reExpandedHeight))?.handled, true);
  assert.equal(store.state!.expanded, false);
  assert.equal(renders, 3);

  // Clicking col 0 on collapsed row re-expands, then clicking the bottom border (row 3) collapses
  assert.equal(widget.handleMouse(clickAt(0, 0, 40, widget.render(40).length))?.handled, true);
  assert.equal(store.state!.expanded, true);
  assert.equal(renders, 4);
  assert.equal(widget.handleMouse(clickAt(20, 3, 40, widget.render(40).length))?.handled, true);
  assert.equal(store.state!.expanded, false);
  assert.equal(renders, 5);
});

test("invalid payloads are rejected without corrupting existing state", () => {
  const store = new PlanStore();
  assert.equal(store.apply({ steps: [{ title: "Keep", status: "in_progress" }] }).ok, true);
  const badCases: unknown[] = [
    undefined,
    "nope",
    [],
    { steps: "not-array" },
    { steps: [{ title: "   ", status: "pending" }] },
    { steps: [{ title: "Bad status", status: "done" }] },
    { title: 123, steps: [{ title: "Ok", status: "pending" }] },
    { steps: [{ title: "Ok", status: "pending", id: 42 }] },
  ];
  for (const bad of badCases) {
    assert.equal(store.apply(bad).ok, false);
    assert.equal(store.state!.steps[0].title, "Keep");
  }
  // Empty array clears
  assert.equal(store.apply({ steps: [] }).ok, true);
  assert.equal(store.state, null);
  // null clears
  store.apply({ steps: [{ title: "Again", status: "pending" }] });
  assert.equal(store.apply(null).ok, true);
  assert.equal(store.state, null);
});

test("PlanWidget wires tool, EventBus, widget lifecycle, and dispose cleanly", async () => {
  const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
  const eventHandlers = new Map<string, Array<(payload: unknown) => void>>();
  type RegisteredTool = { name: string; execute: (...args: unknown[]) => Promise<{ isError?: boolean; content: Array<{ text: string }> }> };
  let registeredTool: RegisteredTool | null = null;
  const setTool = (tool: RegisteredTool) => { registeredTool = tool; };
  const widgetCalls: Array<{ key: string; content: unknown; options?: unknown }> = [];
  let renderRequests = 0;
  let unsubCount = 0;

  const pi = {
    on(event: string, fn: (event: unknown, ctx: unknown) => unknown) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
      return () => { unsubCount++; };
    },
    events: {
      on(channel: string, fn: (payload: unknown) => void) {
        const list = eventHandlers.get(channel) ?? [];
        list.push(fn);
        eventHandlers.set(channel, list);
        return () => { unsubCount++; };
      },
      emit(channel: string, payload: unknown) {
        for (const fn of eventHandlers.get(channel) ?? []) fn(payload);
      },
    },
    registerTool(tool: RegisteredTool) {
      setTool(tool);
    },
  };

  const ctx = {
    ui: {
      setWidget(key: string, content: unknown, options?: unknown) {
        widgetCalls.push({ key, content, options });
        if (typeof content === "function") {
          content({ requestRender: () => { renderRequests++; } }, plainTheme);
        }
      },
    },
  };

  const host = new PlanWidget();
  host.install(pi as never);
  const tool = registeredTool as RegisteredTool | null;
  assert.ok(tool);
  assert.equal(tool.name, PLAN_TOOL_NAME);

  // EventBus update after session_start
  for (const fn of handlers.get("session_start") ?? []) fn({}, ctx);
  pi.events.emit(PLAN_EVENT_CHANNEL, {
    steps: [
      { title: "Scan", status: "completed" },
      { title: "Fix", status: "in_progress" },
    ],
  });
  assert.equal(widgetCalls[0]?.key, PLAN_WIDGET_KEY);
  assert.deepEqual(widgetCalls[0]?.options, { placement: "aboveEditor" });
  assert.ok(renderRequests >= 1);

  // Tool execution accepts optional subtitle rendered as `Plan · <subtitle>`
  const okResult = await tool.execute(
    "call-1",
    { title: "Plan：Release", steps: [{ title: "Scan", status: "completed" }, { title: "Fix", status: "completed" }] },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(okResult.isError, undefined);
  assert.equal(okResult.content[0].text, "Plan · Release updated: 2/2 completed");
  assert.equal(host.store.state?.title, "Release");

  // Invalid tool execution returns isError without wiping existing state
  const errResult = await tool.execute(
    "call-2",
    { steps: [{ title: "Oops", status: "bogus" }] },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(errResult.isError, true);
  assert.equal(host.store.state?.steps.length, 2);

  // Toggle via `/visor plan`
  assert.equal(host.toggle(ctx as never), true);
  assert.equal(host.store.state?.expanded, false);

  // Dispose unmounts widget and unsubscribes all listeners
  host.dispose();
  assert.equal(host.store.state, null);
  assert.equal(widgetCalls[widgetCalls.length - 1]?.content, undefined);
  assert.ok(unsubCount >= 6);
  assert.equal(host.toggle(), false);
});

test("Plan prefix stays fixed and strips leading Plan with CJK/ASCII separators safely", () => {
  const store = new PlanStore();
  const widget = new PlanWidgetComponent(store, () => plainTheme, () => {});
  const cases: Array<[string, string | undefined]> = [
    ["", undefined],
    ["   ", undefined],
    ["Plan", undefined],
    ["plan: ", undefined],
    ["Plan: Head 字段对照", "Head 字段对照"],
    ["Plan：中文冒号", "中文冒号"],
    ["Plan · 中间点", "中间点"],
    ["Plan — 破折号", "破折号"],
    ["Plan｜竖线", "竖线"],
    ["Plan，逗号", "逗号"],
    ["Plan、顿号", "顿号"],
    ["Plan 已恢复", "已恢复"],
    ["Plan已恢复", "已恢复"],
    ["：无前缀符号", "无前缀符号"],
    ["Plan: Plan · 重复前缀", "重复前缀"],
    ["Planning release", "Planning release"],
    ["Release", "Release"],
  ];
  for (const [title, expectedSub] of cases) {
    assert.equal(store.apply({ title, steps: [{ title: "Step", status: "pending" }] }).ok, true);
    const expandedTop = widget.render(80)[0];
    const expectedLeft = expectedSub ? `╭ ▾ Plan · ${expectedSub} ` : "╭ ▾ Plan ";
    assert.equal(expandedTop.startsWith(expectedLeft), true, `expanded input title: ${JSON.stringify(title)} => ${expandedTop}`);
    assert.equal(expandedTop.endsWith(" 0/1 ╮"), true, `expanded input title: ${JSON.stringify(title)} => ${expandedTop}`);

    store.collapse();
    const collapsedLine = widget.render(80)[0].trimEnd();
    const expectedCollapsed = expectedSub ? `▸ Plan · ${expectedSub} · 0/1` : "▸ Plan · 0/1";
    assert.equal(collapsedLine, expectedCollapsed, `collapsed input title: ${JSON.stringify(title)}`);
  }

  // Full subtitle is preserved in store and expands dynamically as terminal width grows.
  const longCjk = "一二三四五六七八九十".repeat(4);
  store.apply({ title: "Plan：" + longCjk, steps: [{ title: "Step", status: "pending" }] });
  assert.equal(store.state!.title, longCjk);
  const narrow = widget.render(40);
  assert.equal(narrow.length, 3, "truncated top border stays on a single row at width 40");
  assert.match(narrow[0], /^╭ ▾ Plan · .+… ─+ 0\/1 ╮$/);
  assert.equal(visibleWidth(narrow[0]), 40);
  const wide = widget.render(110);
  assert.equal(wide.length, 3, "full subtitle stays on a single row at width 110");
  assert.equal(wide[0].startsWith(`╭ ▾ Plan · ${longCjk} `), true);
  assert.equal(wide[0].endsWith(" 0/1 ╮"), true);
  assert.equal(visibleWidth(wide[0]), 110);

  const longAscii = "abcdefghijklmnopqrstuvwxyz0123456789".repeat(2);
  store.apply({ title: longAscii, steps: [{ title: "Step", status: "pending" }] });
  const midHeader = widget.render(60)[0];
  const wideHeader = widget.render(100)[0];
  assert.match(midHeader, /^╭ ▾ Plan · .+… ─+ 0\/1 ╮$/);
  assert.equal(wideHeader.includes(longAscii), true);
  assert.equal(visibleWidth(midHeader), 60);
  assert.equal(visibleWidth(wideHeader), 100);
});

test("toolArgSummary formats visor_plan concisely for steps and incremental updates", () => {
  assert.equal(toolArgSummary("visor_plan", { steps: [] }), "clear");
  assert.equal(
    toolArgSummary("visor_plan", {
      steps: [
        { title: "A", status: "completed" },
        { title: "B", status: "in_progress" },
        { title: "C", status: "skipped" },
      ],
    }),
    "1/2",
  );
  assert.equal(
    toolArgSummary("visor_plan", {
      updates: [
        { step: 1, status: "completed" },
        { step: 2, status: "in_progress" },
      ],
    }),
    "#1 completed · #2 in_progress",
  );
  assert.equal(
    toolArgSummary("visor_plan", {
      updates: [{ id: "verify", status: "completed" }],
    }),
    "verify completed",
  );
  assert.equal(
    toolArgSummary("visor_plan", {
      updates: [
        { step: 1, status: "completed" },
        { step: 2, status: "completed" },
        { step: 3, status: "in_progress" },
      ],
    }),
    "3 updates",
  );
});

test("PlanStore incremental updates work by 1-based step or id, return progress anchors, and reject invalid updates atomically", () => {
  const store = new PlanStore();

  // Reject updates when no plan exists yet
  const noPlan = store.apply({ updates: [{ step: 1, status: "completed" }] });
  assert.equal(noPlan.ok, false);
  assert.match(noPlan.error, /No existing plan/i);

  // Create initial plan with ids
  const created = store.apply({
    title: "Refactor",
    steps: [
      { id: "scan", title: "Scan codebase", status: "in_progress" },
      { id: "edit", title: "Edit module", status: "pending" },
      { id: "test", title: "Run tests", status: "pending" },
    ],
  });
  assert.equal(created.ok, true);
  assert.equal(created.summary, 'Plan · Refactor updated: 0/3 completed · active #1 "Scan codebase" · next #2 "Edit module"');

  // Reject mutually exclusive steps + updates, or neither
  assert.equal(store.apply({ steps: [], updates: [{ step: 1, status: "completed" }] }).ok, false);
  assert.equal(store.apply({}).ok, false);

  // Update by 1-based step index and optional title tweak
  const stepUpdate = store.apply({
    updates: [
      { step: 1, status: "completed" },
      { step: 2, status: "in_progress", title: "Edit plan-widget" },
    ],
  });
  assert.equal(stepUpdate.ok, true);
  assert.equal(stepUpdate.summary, 'Plan · Refactor updated: 1/3 completed · active #2 "Edit plan-widget" · next #3 "Run tests"');
  assert.equal(store.state!.title, "Refactor");
  assert.equal(store.state!.steps[0].status, "completed");
  assert.equal(store.state!.steps[1].status, "in_progress");
  assert.equal(store.state!.steps[1].title, "Edit plan-widget");

  // Update by id
  const idUpdate = store.apply({
    updates: [
      { id: "edit", status: "completed" },
      { id: "test", status: "in_progress" },
    ],
  });
  assert.equal(idUpdate.ok, true);
  assert.equal(idUpdate.summary, 'Plan · Refactor updated: 2/3 completed · active #3 "Run tests"');

  // Atomic rejection: first update is valid, second is out of range -> nothing mutates
  const badBatch = store.apply({
    updates: [
      { step: 3, status: "completed" },
      { step: 9, status: "completed" },
    ],
  });
  assert.equal(badBatch.ok, false);
  assert.match(badBatch.error, /Valid steps:/);
  assert.equal(store.state!.steps[2].status, "in_progress");

  // Mismatched step + id rejected atomically
  const mismatch = store.apply({
    updates: [{ step: 1, id: "test", status: "completed" }],
  });
  assert.equal(mismatch.ok, false);
  assert.equal(store.state!.steps[0].status, "completed");
  assert.equal(store.state!.steps[2].status, "in_progress");
});

test("PlanWidget stale-plan nudge differentiates read-only vs progress tools, respects backoff/cap, and preserves structuredContent", async () => {
  const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
  type RegisteredTool = { name: string; execute: (...args: unknown[]) => Promise<{ isError?: boolean; content: Array<{ text: string }> }> };
  let registeredTool: RegisteredTool | null = null;

  const pi = {
    on(event: string, fn: (event: unknown, ctx: unknown) => unknown) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
      return () => {};
    },
    events: { on: () => () => {} },
    registerTool(tool: RegisteredTool) {
      registeredTool = tool;
    },
  };
  const ctx = {
    ui: {
      setWidget() {},
    },
  };

  const emit = (eventName: string, event: unknown) => {
    let last: unknown;
    for (const fn of handlers.get(eventName) ?? []) {
      last = fn(event, ctx);
    }
    return last as { content?: Array<{ type: string; text?: string }>; structuredContent?: unknown } | undefined;
  };

  const host = new PlanWidget();
  host.install(pi as never);
  const tool = registeredTool as RegisteredTool | null;
  assert.ok(tool);

  emit("agent_start", {});
  emit("turn_start", { turnIndex: 0 });
  await tool.execute(
    "call-plan-1",
    {
      steps: [
        { title: "Inspect", status: "in_progress" },
        { title: "Implement", status: "pending" },
        { title: "Verify", status: "pending" },
      ],
    },
    undefined,
    undefined,
    ctx,
  );

  const fireTool = (toolName: string, opts: { isError?: boolean; parentToolCallId?: string; structuredContent?: unknown } = {}) =>
    emit("tool_result", {
      type: "tool_result",
      toolCallId: "tc",
      toolName,
      input: {},
      content: [{ type: "text", text: "ok" }],
      isError: Boolean(opts.isError),
      ...(opts.parentToolCallId ? { parentToolCallId: opts.parentToolCallId } : {}),
      ...(opts.structuredContent !== undefined ? { structuredContent: opts.structuredContent } : {}),
    });

  // Read-only exploration: 5 turns + 7 reads should NOT nudge yet (needs 7 turns + 10 tools)
  for (let t = 1; t <= 5; t++) {
    emit("turn_start", { turnIndex: t });
    assert.equal(fireTool("read"), undefined);
    if (t <= 2) assert.equal(fireTool("grep"), undefined);
  }
  // Nested calls (codemode) and errors are ignored / do not nudge
  assert.equal(fireTool("edit", { parentToolCallId: "parent-1" }), undefined);

  // Reach 7 turns + 10 read-only tools -> triggers 1st nudge, preserving structuredContent
  emit("turn_start", { turnIndex: 6 });
  assert.equal(fireTool("read"), undefined);
  assert.equal(fireTool("read"), undefined);
  emit("turn_start", { turnIndex: 7 });
  const structured = { ok: true, count: 42 };
  const firstNudge = fireTool("read", { structuredContent: structured });
  assert.ok(firstNudge);
  assert.deepEqual(firstNudge.structuredContent, structured);
  assert.match(firstNudge.content?.[0]?.text ?? "", /\[visor_plan\] Plan is still at 0\/3.*active #1 "Inspect".*ignore if still working on it/);

  // Same-turn parallel tool call does NOT nudge twice
  assert.equal(fireTool("read"), undefined);

  // 2nd nudge with progress tool ('edit') requires backoff: 5 + 2 = 7 turns AND 7 tools
  for (let i = 1; i <= 6; i++) {
    emit("turn_start", { turnIndex: 7 + i });
    assert.equal(fireTool(i === 1 ? "edit" : "read"), undefined);
  }
  emit("turn_start", { turnIndex: 14 });
  // Errored tool result does NOT nudge
  assert.equal(fireTool("bash", { isError: true }), undefined);
  // Next non-error tool in same turn triggers 2nd nudge
  const secondNudge = fireTool("bash");
  assert.ok(secondNudge);
  assert.match(secondNudge.content?.[0]?.text ?? "", /\[visor_plan\] Plan is still at 0\/3/);

  // Hard cap: 2 nudges max per run -> even after 15 more turns & tools, no 3rd nudge
  for (let i = 1; i <= 15; i++) {
    emit("turn_start", { turnIndex: 14 + i });
    assert.equal(fireTool("edit"), undefined);
  }

  // New run + last step only (no pending steps) -> never nudges
  emit("agent_start", {});
  emit("turn_start", { turnIndex: 0 });
  await tool.execute(
    "call-plan-2",
    {
      updates: [
        { step: 1, status: "completed" },
        { step: 2, status: "completed" },
        { step: 3, status: "in_progress" },
      ],
    },
    undefined,
    undefined,
    ctx,
  );
  for (let i = 1; i <= 10; i++) {
    emit("turn_start", { turnIndex: i });
    assert.equal(fireTool("edit"), undefined);
    assert.equal(fireTool("bash"), undefined);
  }

  host.dispose();
});

test("duplicate step ids are rejected, updates allow title-only renames, and standalone title updates subtitle", () => {
  const store = new PlanStore();

  // Standalone title fails when no plan exists
  assert.equal(store.apply({ title: "No plan yet" }).ok, false);

  // Duplicate id rejected on creation
  const dup = store.apply({
    steps: [
      { id: "a", title: "First", status: "in_progress" },
      { id: "a", title: "Second", status: "pending" },
    ],
  });
  assert.equal(dup.ok, false);
  assert.match(dup.error, /duplicate id "a"/i);
  assert.equal(store.state, null);

  // Valid plan
  assert.equal(
    store.apply({
      title: "Phase 1",
      steps: [
        { id: "a", title: "First", status: "in_progress" },
        { id: "b", title: "Second", status: "pending" },
      ],
    }).ok,
    true,
  );

  // Update with title only preserves existing status
  const renameStep = store.apply({ updates: [{ id: "a", title: "First (refined)" }] });
  assert.equal(renameStep.ok, true);
  assert.equal(store.state!.steps[0].title, "First (refined)");
  assert.equal(store.state!.steps[0].status, "in_progress");

  // Update with neither status nor title is rejected
  const emptyUpdate = store.apply({ updates: [{ step: 1 }] });
  assert.equal(emptyUpdate.ok, false);
  assert.match(emptyUpdate.error, /at least 'status' or 'title'/i);

  // Standalone title updates subtitle without altering steps
  const renameTitle = store.apply({ title: "Plan: Phase 2" });
  assert.equal(renameTitle.ok, true);
  assert.equal(store.state!.title, "Phase 2");
  assert.equal(store.state!.steps[0].title, "First (refined)");

  // toolArgSummary formats title-only update and standalone title cleanly
  assert.equal(toolArgSummary("visor_plan", { updates: [{ step: 2, title: "Clarify scope" }] }), "#2 Clarify scope");
  assert.equal(toolArgSummary("visor_plan", { title: "Phase 2" }), "Phase 2");
});

test("long plans render an 8-step scrollable viewport with auto-follow, trapped wheel, and indicator paging", () => {
  const store = new PlanStore();
  let renders = 0;
  const widget = new PlanWidgetComponent(store, () => plainTheme, () => { renders++; });

  // 8 steps: no windowing, no indicators, wheel passes through to chat
  store.apply({
    steps: Array.from({ length: 8 }, (_, idx) => ({
      title: `Short ${idx + 1}`,
      status: idx === 0 ? "in_progress" : "pending",
    })),
  });
  const shortLines = widget.render(48);
  assert.equal(shortLines.length, 10); // top + 8 steps + bottom
  assert.equal(shortLines.some((l) => l.includes("earlier") || l.includes("more")), false);
  assert.equal(widget.handleMouse(wheelAt(4, 2, 48, shortLines.length, 1)), undefined);

  // 14 steps with #6 active -> auto-follows at offset 3 (#4..#11 visible, 3 earlier, 3 more)
  store.apply({
    steps: Array.from({ length: 14 }, (_, idx) => ({
      title: `Step ${idx + 1}`,
      status: idx < 5 ? "completed" : idx === 5 ? "in_progress" : "pending",
    })),
  });
  assert.equal(store.state!.scrollOffset, 3);
  assert.equal(store.state!.manualScroll, false);

  let lines = widget.render(48);
  assert.equal(lines.length, 12); // top + ↑ earlier + 8 steps + ↓ more + bottom
  assert.match(lines[1], /^│ ↑ 3 earlier\s+│$/);
  assert.match(lines[2], /^│ ● Step 4\s+│$/);
  assert.match(lines[9], /^│ ○ Step 11\s+│$/);
  assert.match(lines[10], /^│ ↓ 3 more\s+│$/);
  for (const line of lines) assert.equal(visibleWidth(line), 48);

  // Wheel up (positive delta on macOS) scrolls up by 1 step inside box and enters manualScroll mode
  const upRes = widget.handleMouse(wheelAt(10, 4, 48, lines.length, 3));
  assert.equal(upRes?.handled, true);
  assert.equal(upRes?.render, true);
  assert.equal(store.state!.scrollOffset, 2);
  assert.equal(store.state!.manualScroll, true);

  // Model mid-run update does NOT yank the user away while manually browsing
  store.apply({
    updates: [
      { step: 6, status: "completed" },
      { step: 7, status: "in_progress" },
    ],
  });
  assert.equal(store.state!.scrollOffset, 2);
  assert.equal(store.state!.manualScroll, true);

  // Scroll all the way to top (1 step per wheel tick); further wheel up stays trapped inside box
  lines = widget.render(48);
  assert.equal(widget.handleMouse(wheelAt(10, 4, 48, lines.length, 2))?.handled, true);
  assert.equal(store.state!.scrollOffset, 1);
  assert.equal(widget.handleMouse(wheelAt(10, 4, 48, lines.length, 2))?.handled, true);
  assert.equal(store.state!.scrollOffset, 0);
  lines = widget.render(48);
  assert.equal(lines.length, 11); // top + 8 steps + ↓ 6 more + bottom (no ↑ row at top)
  assert.match(lines[1], /^│ ● Step 1\s+│$/);
  assert.match(lines[9], /^│ ↓ 6 more\s+│$/);
  const atTopWheel = widget.handleMouse(wheelAt(10, 4, 48, lines.length, 1));
  assert.equal(atTopWheel?.handled, true);
  assert.equal(atTopWheel?.render, false);

  // Clicking ↓ indicator row pages down by 4 without collapsing
  const pageDown = widget.handleMouse(clickAt(6, 9, 48, lines.length));
  assert.equal(pageDown?.handled, true);
  assert.equal(store.state!.expanded, true);
  assert.equal(store.state!.scrollOffset, 4);

  // Scroll to bottom; further wheel down (negative delta) stays trapped inside box
  lines = widget.render(48);
  assert.equal(widget.handleMouse(clickAt(6, 10, 48, lines.length))?.handled, true);
  assert.equal(store.state!.scrollOffset, 6);
  lines = widget.render(48);
  assert.equal(lines.length, 11); // top + ↑ 6 earlier + 8 steps + bottom (no ↓ row at bottom)
  assert.match(lines[1], /^│ ↑ 6 earlier\s+│$/);
  assert.match(lines[9], /^│ ○ Step 14\s+│$/);
  const atBottomWheel = widget.handleMouse(wheelAt(10, 4, 48, lines.length, -2));
  assert.equal(atBottomWheel?.handled, true);
  assert.equal(atBottomWheel?.render, false);

  // Clicking ↑ indicator row pages up by 4 without collapsing
  assert.equal(widget.handleMouse(clickAt(6, 1, 48, lines.length))?.handled, true);
  assert.equal(store.state!.expanded, true);
  assert.equal(store.state!.scrollOffset, 2);

  // Clicking header collapses, and re-expanding snaps back to auto-follow around #7 (offset 4)
  lines = widget.render(48);
  assert.equal(widget.handleMouse(clickAt(4, 0, 48, lines.length))?.handled, true);
  assert.equal(store.state!.expanded, false);
  assert.equal(widget.handleMouse(clickAt(4, 0, 48, widget.render(48).length))?.handled, true);
  assert.equal(store.state!.expanded, true);
  assert.equal(store.state!.manualScroll, false);
  assert.equal(store.state!.scrollOffset, 4);
  assert.ok(renders > 0);
});
