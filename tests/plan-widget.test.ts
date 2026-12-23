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
  const lines = widget.render(240);
  // 1 header + 5 steps (no Collapse footer, no trailing blank line)
  assert.equal(lines.length, 6);
  assert.match(lines[0], /<fg:accent>▾<\/fg:accent> <fg:text><b>Plan<\/b><\/fg:text><fg:muted> · <\/fg:muted><fg:muted>1\/4<\/fg:muted><fg:muted> · <\/fg:muted><fg:error>1 failed<\/fg:error>/);
  assert.match(lines[1], /<fg:borderMuted>│<\/fg:borderMuted> <fg:dim>●<\/fg:dim> <fg:dim>Done step<\/fg:dim>/);
  assert.match(lines[2], /<fg:borderMuted>│<\/fg:borderMuted> <fg:text>●<\/fg:text> <fg:text><b>Active step<\/b><\/fg:text>/);
  assert.match(lines[3], /<fg:borderMuted>│<\/fg:borderMuted> <fg:dim>○<\/fg:dim> <fg:muted>Todo step<\/fg:muted>/);
  assert.match(lines[4], /<fg:borderMuted>│<\/fg:borderMuted> <fg:error>✗<\/fg:error> <fg:error>Broken step<\/fg:error>/);
  assert.match(lines[5], /<fg:borderMuted>│<\/fg:borderMuted> <fg:dim>–<\/fg:dim> <fg:dim>Skipped step<\/fg:dim>/);
});

test("expanded and collapsed states keep exact column alignment with no right border", () => {
  const store = new PlanStore();
  store.apply({
    steps: [
      { title: "核交稿凭据，读报告", status: "completed" },
      { title: "逐条核实并修改", status: "in_progress" },
    ],
  });
  const widget = new PlanWidgetComponent(store, () => plainTheme, () => {});
  const expanded = widget.render(48);
  assert.equal(expanded.length, 3);
  assert.equal(expanded[0].indexOf("▾"), 0);
  assert.equal(expanded[0].indexOf("Plan"), 2);
  assert.equal(expanded[1].indexOf("│"), 0);
  assert.equal(expanded[1].indexOf("●"), 2);
  assert.equal(expanded[2].indexOf("│"), 0);
  for (let i = 0; i < expanded.length; i++) {
    assert.equal(visibleWidth(expanded[i]), 48);
    assert.equal(expanded[i].endsWith("  "), true, `row ${i} must keep 2-col right margin`);
    assert.equal(expanded[i].includes("╮"), false);
    assert.equal(expanded[i].includes("╯"), false);
    assert.equal(expanded[i].includes("┘"), false);
    assert.equal(expanded[i].includes("┐"), false);
    assert.equal(expanded[i].trimEnd().endsWith("│"), false);
  }

  store.collapse();
  const collapsed = widget.render(48);
  assert.equal(collapsed.length, 1);
  assert.equal(collapsed[0].indexOf("▸"), 0);
  assert.equal(collapsed[0].indexOf("Plan"), 2);
});

test("narrow terminals and CJK wrap multi-line without truncation", () => {
  const store = new PlanStore();
  const longStep = "逐条核实所有检查项并完成最终修改与验证";
  store.apply({
    title: "验收检查清单",
    steps: [{ title: longStep, status: "in_progress" }],
  });
  const widget = new PlanWidgetComponent(store, () => plainTheme, () => {});
  const width = 20;
  const lines = widget.render(width);
  assert.ok(lines.length >= 3, "expected wrapped step lines on narrow terminal");
  for (const [idx, line] of lines.entries()) {
    assert.ok(visibleWidth(line) <= width, `line width ${visibleWidth(line)} exceeds ${width}: "${line}"`);
    if (idx > 0) assert.equal(line.includes("…"), false, "step lines must wrap instead of truncating");
  }
  const headerWrappedEnd = lines.findIndex((line, idx) => idx > 0 && line.includes("●"));
  assert.equal(headerWrappedEnd, 1, "subtitle truncates to fit one line while keeping Plan and 0/1");
  assert.match(lines[0], /^▾ Plan · 验… · 0\/1/);
  const bodyJoined = lines
    .slice(headerWrappedEnd)
    .map((line) => stripTerminalSequences(line).replace(/^│   /, "").replace(/^│ ● /, "").trim())
    .join("");
  assert.equal(bodyJoined, longStep);
  // Every wrapped step continuation line keeps the left guide at col 0 and aligns text at col 4.
  for (let i = headerWrappedEnd; i < lines.length; i++) {
    assert.equal(lines[i].indexOf("│"), 0);
    if (i > headerWrappedEnd) assert.equal(lines[i].startsWith("│   "), true);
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
  assert.match(widget.render(48)[0], /^▾ Plan · 1\/2 · paused\s+$/);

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
  assert.match(widget.render(48)[0], /^▾ Plan · 1\/2 · 1 failed\s+$/);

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
  assert.match(widget.render(48)[0], /^▾ Plan · 0\/0\s+$/);
});

test("mouse clicks toggle header and step text rows, and ignore side margins and right clicks", () => {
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
  const height = lines.length; // 3 (header + 2 steps)

  // Right 2-col margin ignored on both header and body rows
  assert.equal(widget.handleMouse(clickAt(38, 0, 40, height)), undefined);
  assert.equal(widget.handleMouse(clickAt(39, 1, 40, height)), undefined);
  // Right button ignored on both header and body rows
  assert.equal(widget.handleMouse(clickAt(2, 0, 40, height, "right")), undefined);
  assert.equal(widget.handleMouse(clickAt(4, 1, 40, height, "right")), undefined);
  assert.equal(renders, 0);

  // Clicking a step text row (row 1) toggles collapse
  const bodyCollapseHit = widget.handleMouse(clickAt(4, 1, 40, height));
  assert.equal(bodyCollapseHit?.handled, true);
  assert.equal(store.state!.expanded, false);
  assert.equal(renders, 1);

  // Clicking header row (row 0, including col 0 aligned with RunGroup) re-expands
  const collapsedHeight = widget.render(40).length;
  const expandHit = widget.handleMouse(clickAt(0, 0, 40, collapsedHeight));
  assert.equal(expandHit?.handled, true);
  assert.equal(store.state!.expanded, true);
  assert.equal(renders, 2);

  // Clicking second step row (row 2) also collapses
  const reExpandedHeight = widget.render(40).length;
  assert.equal(widget.handleMouse(clickAt(6, 2, 40, reExpandedHeight))?.handled, true);
  assert.equal(store.state!.expanded, false);
  assert.equal(renders, 3);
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
  const cases: Array<[string, string]> = [
    ["", "▾ Plan · 0/1"],
    ["   ", "▾ Plan · 0/1"],
    ["Plan", "▾ Plan · 0/1"],
    ["plan: ", "▾ Plan · 0/1"],
    ["Plan: Head 字段对照", "▾ Plan · Head 字段对照 · 0/1"],
    ["Plan：中文冒号", "▾ Plan · 中文冒号 · 0/1"],
    ["Plan · 中间点", "▾ Plan · 中间点 · 0/1"],
    ["Plan — 破折号", "▾ Plan · 破折号 · 0/1"],
    ["Plan｜竖线", "▾ Plan · 竖线 · 0/1"],
    ["Plan，逗号", "▾ Plan · 逗号 · 0/1"],
    ["Plan、顿号", "▾ Plan · 顿号 · 0/1"],
    ["Plan 已恢复", "▾ Plan · 已恢复 · 0/1"],
    ["Plan已恢复", "▾ Plan · 已恢复 · 0/1"],
    ["：无前缀符号", "▾ Plan · 无前缀符号 · 0/1"],
    ["Plan: Plan · 重复前缀", "▾ Plan · 重复前缀 · 0/1"],
    ["Planning release", "▾ Plan · Planning release · 0/1"],
    ["Release", "▾ Plan · Release · 0/1"],
  ];
  for (const [title, expected] of cases) {
    assert.equal(store.apply({ title, steps: [{ title: "Step", status: "pending" }] }).ok, true);
    assert.equal(widget.render(80)[0].trimEnd(), expected, `input title: ${JSON.stringify(title)}`);
  }

  // Full subtitle is preserved in store and expands dynamically as terminal width grows.
  const longCjk = "一二三四五六七八九十".repeat(4);
  store.apply({ title: "Plan：" + longCjk, steps: [{ title: "Step", status: "pending" }] });
  assert.equal(store.state!.title, longCjk);
  const narrow = widget.render(40);
  assert.equal(narrow.length, 2, "truncated header stays on a single row at width 40");
  assert.ok(narrow[0].includes("… · 0/1"));
  assert.ok(visibleWidth(narrow[0]) <= 40);
  const wide = widget.render(100);
  assert.equal(wide.length, 2, "full subtitle stays on a single row at width 100");
  assert.equal(wide[0].trimEnd(), `▾ Plan · ${longCjk} · 0/1`);

  const longAscii = "abcdefghijklmnopqrstuvwxyz0123456789".repeat(2);
  store.apply({ title: longAscii, steps: [{ title: "Step", status: "pending" }] });
  const midHeader = widget.render(60)[0].trimEnd();
  const wideHeader = widget.render(100)[0].trimEnd();
  assert.ok(midHeader.includes("… · 0/1"));
  assert.ok(wideHeader.includes(longAscii));
  assert.ok(visibleWidth(wideHeader) > visibleWidth(midHeader));
});

test("toolArgSummary formats visor_plan concisely", () => {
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
});
