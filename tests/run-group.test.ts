import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { before, test } from "node:test";
import * as Pi from "@earendil-works/pi-coding-agent";
import { Box, Container, Spacer, Text, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { RunGroup } from "../src/run-group.js";
import { RunGroup as BaselineRunGroup } from "./fixtures/baseline-run-group.js";
import { CommentaryRunChild } from "../src/run-child.js";
import { type RunTheme } from "../src/run-style.js";
import { EXCLUDED, patchToolExecutionComponent } from "../src/tool-display.js";
import { ThinkingManager } from "../src/thinking.js";

const themeModule = await import(new URL("./modes/interactive/theme/theme.js", import.meta.resolve("@earendil-works/pi-coding-agent")).href);
Pi.initTheme("dark");
const currentTheme = () => themeModule.theme as RunTheme;
const start = new Date(2026, 9, 1, 10, 4, 12).getTime();
const ui = { requestRender() {} } as never;
const plain = (lines: readonly string[]) => lines.map(stripTerminalSequences);
const thinking = new ThinkingManager();
before(() => { assert.ok(patchToolExecutionComponent()); assert.ok(thinking.installPatch()); });

function message(text: string, thought?: string) {
  return { role: "assistant", content: [...(thought ? [{ type: "thinking", thinking: thought }] : []), { type: "text", text }],
    timestamp: start, stopReason: "toolUse", api: "fixture", provider: "fixture", model: "fixture",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } } as never;
}
function tool(name: string, args: unknown, text?: string, error = false, details?: unknown, definition?: ConstructorParameters<typeof Pi.ToolExecutionComponent>[4]) {
  const c = new Pi.ToolExecutionComponent(name, name + "-fixture", args, {}, definition, ui, process.cwd());
  c.setArgsComplete();
  if (text !== undefined) c.updateResult({ content: [{ type: "text", text }], details, isError: error });
  return c;
}

// A small fixed fixture covers every visual row; real native definitions have separate checks below.
function fixture(state: string) {
  const group = new RunGroup({ index: 1, timestamp: start, durationMs: state === "live" ? 3000 : 27000, live: state === "live", tokens: { input: 1200, cache: 34000, output: 560 },
    // v3: a failed tool does not fail the request. The "error" state keeps request outcome "completed".
    outcome: state === "interrupted" ? "interrupted" : "completed" }, currentTheme, state !== "A");
  const note = group.addCommentary(new Pi.AssistantMessageComponent(message("Trace the settled duration.\nKeep the native diff.")), { timestamp: start, durationMs: 1000 });
  const first = group.addTool(tool("bash", { command: "printf hello" }, "hello\nworld"), { timing: { timestamp: start + 1000, durationMs: 136 } });
  const second = group.addTool(tool("bash", { command: "npm run check" }, state === "live" ? undefined : state === "error" ? "failed\nExit code: 1" : "all checks passed", state === "error" || state === "interrupted", { exitCode: state === "error" ? 1 : undefined }),
    { timing: { timestamp: start + 2000, durationMs: 312 }, stopped: state === "interrupted" });
  if (state === "C") first.setExpanded(true);
  return { group, note, first, second };
}

// Gate 2 revision: expanded frames connect ▾ and ▴ with a continuous left guide.
// Collapsed frames retain plain metadata indentation; no corners or four-sided box.
for (const width of [80, 120]) {
  for (const state of ["A", "B", "C", "error", "interrupted", "live"]) {
    test(`continuous expanded guide frame ${state} at ${width} columns`, () => {
      const { group } = fixture(state);
      const rendered = group.render(width);
      const rows = plain(rendered);
      for (const line of rendered) assert.equal(visibleWidth(line), width);
      assert.match(rows[0], new RegExp(`^${state === "A" ? "▸" : "▾"} ● Run 1 · `));
      assert.match(rows[1], state === "A" ? /^ {2}\S/ : /^│ \S/, "metadata gutter follows expansion state");
      assert.ok(!rows.some((line) => /[└┌┐├┤]/.test(line)), "no corners or branching rules");
      if (state !== "A") assert.ok(rows.slice(1, -1).every((line) => line.startsWith("│")), "guide is continuous, including blank rows");
      if (state === "A") {
        assert.equal(rows.length, 2);
      } else {
        assert.ok(rows.at(-1)!.startsWith("▴ Collapse · Run 1"));
        assert.ok(rows.some((line) => line.startsWith("│ ● Bash(printf hello)")));
      }
    });
  }
}

test("frame uses the exact current Pi semantic colors", () => {
  const calls: Array<[string, string]> = [];
  const base = currentTheme();
  const recording: RunTheme = { fg: (color, text) => { calls.push([color, text]); return base.fg(color, text); }, bg: base.bg.bind(base), bold: base.bold.bind(base) };
  for (const [outcome, live, dot, glyph] of [["completed", false, "dim", "●"], ["failed", false, "dim", "✗"], ["interrupted", false, "dim", "●"], ["completed", true, "text", "●"]] as const) {
    calls.length = 0;
    const g = new RunGroup({ index: 2, live, outcome: live ? undefined : outcome }, () => recording);
    g.addTool(tool("bash", { command: "echo x" }, "x"));
    g.render(80);
    assert.ok(calls.some(([color, text]) => color === dot && text === glyph));
  }
  assert.ok(calls.some(([color, text]) => color === "accent" && /▸|▾/.test(text)));
  assert.ok(calls.some(([color, text]) => color === "text" && text.includes("Run 2")));
  assert.ok(calls.some(([color, text]) => color === "muted" && text === "1 tool"));
  // Gate 2 revision: expanded guide follows the theme's subdued border colour.
  assert.ok(calls.some(([color, text]) => color === "borderMuted" && text === "│"));
  assert.equal(themeModule.getResolvedThemeColors("dark").borderMuted, "#768186");
});

test("grouped footer is clean without Box backgrounds, and pending/error colors are exact", () => {
  const t = currentTheme();
  const { group, second } = fixture("error");
  const lines = group.render(80);
  assert.ok(lines.some((line) => line.includes(t.fg("error", "  ✗ exit 1")) && line.includes(t.fg("muted", " · 312ms"))));
  second.setExpanded(true);
  const expandedLines = group.render(80);
  assert.ok(expandedLines.some((line) => line.includes(t.fg("error", "failed"))), "failed tool body renders in error coral red");
  const { group: live } = fixture("live");
  const pending = live.render(80).find((line) => stripTerminalSequences(line).includes("  pending"))!;
  assert.ok(pending.includes(t.fg("muted", "  pending")));
  assert.ok(!pending.includes(themeModule.theme.getBgAnsi("toolPendingBg")));
  assert.ok(!lines.some((line) => line.includes(themeModule.theme.getBgAnsi("toolErrorBg"))));
  // Gate 2 revision: the guide occupies column zero without moving the content.
  assert.ok(plain(lines).some((line) => line.startsWith("│ ● Bash(")), "tools retain their content column");
  assert.ok(plain(lines).some((line) => line.startsWith("│ ● Commentary ")), "commentary shares the same alignment");
});

test("an open pending child shows one call line and a pending footer", () => {
  for (const [name, args, definition, expectedCall] of [
    ["bash", { command: "echo x" }, undefined, "Bash(echo x)"],
    ["read", { path: "read.txt" }, Pi.createReadToolDefinition(process.cwd()), "Read(read.txt)"],
  ] as const) {
    const group = new RunGroup({ index: 1, live: true }, currentTheme);
    const view = group.addTool(tool(name, args, undefined, false, undefined, definition));
    view.setExpanded(true);
    const lines = plain(view.render(76)).map((line) => line.trim());
    assert.match(lines[0], new RegExp(`^[●○] ${expectedCall.replace(/[()]/g, "\\$&")}$`));
    assert.equal(lines[1], "pending");
    assert.equal(lines.filter((l) => l.includes(expectedCall)).length, 1);
  }
});

test("ordinary Pi edit footer and dot follow execution, not argument streaming", (t) => {
  let now = start;
  t.mock.method(Date, "now", () => now);
  const theme = currentTheme();
  const group = new RunGroup({ index: 1, live: true }, currentTheme, true);
  const edit = new Pi.ToolExecutionComponent("edit", "edit-start", { path: "synthetic.txt" }, {},
    Pi.createEditToolDefinition(process.cwd()), ui, process.cwd());
  const view = group.addTool(edit);
  const check = (dot: "dim" | "text", footer: string) => {
    const rows = view.render(80);
    assert.ok(rows[0].includes(theme.fg(dot, "●")));
    assert.deepEqual(plain(rows).map((line) => line.trim()), ["● Edit(synthetic.txt)", footer]);
  };
  check("text", "pending");
  now += 5_000;
  edit.setArgsComplete();
  check("text", "pending");
  edit.markExecutionStarted();
  check("text", "running");
  now += 1_250;
  edit.updateResult({ content: [{ type: "text", text: "synthetic edit progress" }], isError: false }, true);
  check("text", "running · 1s");
  edit.updateResult({ content: [{ type: "text", text: "synthetic edit done" }], isError: false });
  check("dim", "Applied edit · 1.25s");
});

test("missing or invalid timing has no invented separators; stopped tools are not errors", () => {
  const group = new RunGroup({ index: 7, outcome: "interrupted" }, currentTheme, true);
  group.addCommentary(new Pi.AssistantMessageComponent(message("One note")), { timestamp: NaN, durationMs: -1 });
  group.addTool(tool("bash", {}, "interrupted", true), { timing: {}, stopped: true });
  const lines = plain(group.render(120));
  // OLD: "0/1 tool · 1 note" and "↳ Stopped". NEW (Gate 1): row 2 shows "N tools" only; the run reads Interrupted.
  assert.ok(lines.some((line) => line.includes("1 tool")));
  assert.ok(lines.some((line) => line.startsWith("▾ ● Run 7 · Interrupted") || line.startsWith("▸ ● Run 7 · Interrupted")));
  assert.ok(!lines.some((line) => /Error ·|0ms|\(ctrl\+o\)/.test(line)));
});

test("empty grouped tool results show Done instead of 0 lines", () => {
  const group = new RunGroup({ index: 1 }, currentTheme, true);
  group.addTool(tool("bash", {}, ""), { timing: {} });
  assert.ok(plain(group.render(80)).some((line) => line.includes("  Done")));
});

test("commentary state is per group instance, native final text and thinking controls stay native", () => {
  const inside = new Pi.AssistantMessageComponent(message("**Trace** the source.\nRead the diff.", "private reasoning"));
  const outside = new Pi.AssistantMessageComponent(message("Final answer stays **native**."));
  const nativeRender = outside.render;
  const nativeExpanded = (inside as unknown as { setExpanded(v: boolean): void }).setExpanded;
  const view = new CommentaryRunChild(inside, currentTheme, { timestamp: start, durationMs: 2000 });
  assert.equal(view.render(80).length, 2);
  view.setGroupExpanded(true);
  assert.equal((inside as unknown as { __visorThinkExpanded?: boolean }).__visorThinkExpanded, undefined);
  const open = plain(view.render(80)).map((line) => line.trimEnd());
  assert.match(open[0], /^● Commentary \*\*Trace\*\*/);
  assert.equal(open[1], "  2 lines · 2s");
  assert.match(open[2], /Thought/);
  assert.equal(open[3], "  **Trace** the source.");
  assert.ok(view.render(80)[3].includes(themeModule.theme.getFgAnsi("muted")));
  assert.equal((inside as unknown as { setExpanded(v: boolean): void }).setExpanded, nativeExpanded);
  const other = new CommentaryRunChild(new Pi.AssistantMessageComponent(message("Other commentary")), currentTheme);
  assert.equal(other.expanded, false);
  assert.equal(outside.render, nativeRender);
  assert.ok(!plain(outside.render(80)).some((line) => line.includes("Commentary")));
  const thought = view.thoughtLines[0];
  thought.setExpanded(true);
  assert.ok(plain(view.render(80)).some((line) => line.includes("private reasoning")));
  assert.equal(view.expanded, true);
  view.setGroupExpanded(false);
  assert.equal(view.render(80).length, 2);
  assert.equal(thought.expanded, true);
});

test("commentary open form and supplied partial timing retain exact rows at 80 and 120", () => {
  for (const width of [80, 120]) {
    const note = new CommentaryRunChild(new Pi.AssistantMessageComponent(message("First note line.\nSecond note line.")), currentTheme, { timestamp: start });
    note.setGroupExpanded(true);
    assert.deepEqual(plain(note.render(width)).map((line) => line.trimEnd()), [
      "● Commentary First note line.", "  2 lines", "  First note line.", "  Second note line.",
    ]);
    note.setMetadata({ timestamp: NaN, durationMs: 2000 });
    assert.equal(plain(note.render(width))[1].trimEnd(), "  2 lines · 2s");
    const group = new RunGroup({ index: 1 }, currentTheme, true);
    group.addTool(tool("bash", {}, "body"), { timing: { durationMs: 42 } });
    const rows = plain(group.render(width));
    assert.ok(!rows.some((line) => /error|kept open|\(ctrl\+o\)/.test(line)), "zero errors and old hints are hidden");
    assert.ok(rows.some((line) => line.includes("  1 line · 42ms")));
  }
});

test("every parent count is singular at one and plural otherwise, hiding zero notes", () => {
  for (const count of [0, 1, 2]) {
    const group = new RunGroup({ index: 1, outcome: "interrupted" }, currentTheme, true);
    group.addTool(tool("bash", {}, "stopped", true), { timing: {}, stopped: true });
    for (let i = 0; i < count; i++) {
      group.addTool(tool("bash", {}, "failed", true), { timing: {} });
      group.addCommentary(new Pi.AssistantMessageComponent(message("Note")), { timestamp: NaN });
    }
    const text = plain(group.render(120)).join("\n");
    const tools = count + 1;
    // OLD: "N/M tools" plus "N notes". NEW (Gate 1): row 2 is "N tools"; errors appear only when non-zero.
    const expected = [
      `${tools} ${tools === 1 ? "tool" : "tools"}`,
      ...(count ? [`${count} ${count === 1 ? "error" : "errors"}`] : []),
    ];
    assert.ok(text.includes(expected.join(" · ")), expected.join(" · "));
  }
});

test("commentary aligns to full innerWidth and computes thought row geometry", () => {
  const note = new CommentaryRunChild(new Pi.AssistantMessageComponent(message("x".repeat(100), "reasoning")), currentTheme, { timestamp: start, durationMs: 2000 });
  note.setGroupExpanded(true);
  const width = 40;
  const rows = note.render(width);
  assert.ok(plain(rows)[0].startsWith("● Commentary"));
  assert.ok(rows.every((line) => visibleWidth(line) <= width));
  const thought = note.thoughtLayout(width)[0];
  assert.equal(thought.start, plain(rows).slice(0, thought.start).length);
  assert.equal(thought.x, 2);
  assert.equal(thought.height, thought.component.render(thought.width).length);
  assert.match(stripTerminalSequences(rows[thought.start]), /Thought/);
  assert.ok(plain(rows).some((line) => line.includes("…")));
});

test("standalone Spacer(1) and CustomMessageComponent leading spacer do not double-space compaction boxes", () => {
  const bg = (s: string) => `\x1b[48;5;236m${s}\x1b[49m`;
  const hasBg = (line: string) => line.includes("\x1b[48;5;236m");
  const trailingBgClean = (line: string) => {
    const lastBg = line.lastIndexOf("\x1b[48;5;236m");
    const lastReset = Math.max(line.lastIndexOf("\x1b[49m"), line.lastIndexOf("\x1b[0m"));
    return lastBg >= 0 && lastReset > lastBg && line.endsWith("  ");
  };

  // Middle box preceded by custom message + standalone Spacer(1) and followed by a tool.
  const mid = new RunGroup({ index: 1 }, currentTheme, true);
  mid.addTool(tool("edit", { path: "a.ts" }, "done"));
  const custom = new Container();
  custom.addChild(new Spacer(1));
  custom.addChild(new Text("Smart compact applied", 0, 0));
  mid.addRow(custom);
  mid.addRow(new Spacer(1));
  const box = new Box(1, 1, bg);
  box.addChild(new Text("[compaction]", 0, 0));
  mid.addRow(box);
  mid.addTool(tool("edit", { path: "b.ts" }, "done"));
  const raw = mid.render(80);
  const lines = plain(raw);
  const compactIndex = lines.findIndex((line) => line.includes("[compaction]"));
  assert.ok(compactIndex >= 3);
  assert.ok(hasBg(raw[compactIndex - 1]));
  assert.ok(hasBg(raw[compactIndex + 1]));
  // Symmetric horizontal margins: 2 cols left ("│ ") and 2 cols right ("  " without bg).
  assert.ok(trailingBgClean(raw[compactIndex]), "box row leaves 2 uncolored columns on the right");
  assert.ok(trailingBgClean(raw[compactIndex - 1]), "box top padding leaves 2 uncolored columns on the right");
  assert.ok(trailingBgClean(raw[compactIndex + 1]), "box bottom padding leaves 2 uncolored columns on the right");
  assert.equal(lines[compactIndex].length, 80);
  // Exactly one blank separator row above and below the box.
  assert.equal(lines[compactIndex - 2].trim(), "│");
  assert.ok(lines[compactIndex - 3].includes("Smart compact applied"));
  assert.equal(lines[compactIndex + 2].trim(), "│");
  assert.ok(lines[compactIndex + 3].includes("Edit(b.ts)"));

  // Trailing box right before Collapse · Run N keeps symmetric top/bottom blank rows.
  const trailing = new RunGroup({ index: 4 }, currentTheme, true);
  trailing.addTool(tool("edit", { path: "c.ts" }, "done"));
  const tailBox = new Box(2, 1, bg);
  tailBox.addChild(new Text("[smart-compact-context]", 0, 0));
  trailing.addRow(tailBox);
  const tailRaw = trailing.render(80);
  const tailLines = plain(tailRaw);
  const tailIdx = tailLines.findIndex((line) => line.includes("[smart-compact-context]"));
  assert.equal(tailLines[tailIdx - 2].trim(), "│");
  assert.equal(tailLines[tailIdx + 2].trim(), "│");
  assert.ok(tailLines[tailIdx + 3].startsWith("▴ Collapse · Run 4"));
  assert.ok(trailingBgClean(tailRaw[tailIdx]));

  // Leading box right after metadata row keeps symmetric top/bottom blank rows.
  const leading = new RunGroup({ index: 2 }, currentTheme, true);
  const headBox = new Box(2, 1, bg);
  headBox.addChild(new Text("[branch]", 0, 0));
  leading.addRow(headBox);
  leading.addTool(tool("edit", { path: "d.ts" }, "done"));
  const headRaw = leading.render(80);
  const headLines = plain(headRaw);
  const headIdx = headLines.findIndex((line) => line.includes("[branch]"));
  assert.equal(headLines[headIdx - 2].trim(), "│");
  assert.ok(headLines[headIdx - 3].includes("1 tool"));
  assert.equal(headLines[headIdx + 2].trim(), "│");
  assert.ok(headLines[headIdx + 3].includes("Edit(d.ts)"));
  assert.ok(trailingBgClean(headRaw[headIdx]));
});

test("settled children cache by width, revision and current theme; live updates do not repaint siblings", () => {
  let theme = currentTheme();
  const group = new RunGroup({ index: 1, live: true }, () => theme);
  const settled = group.addTool(tool("bash", {}, "settled output"));
  const liveComponent = tool("bash", {}, undefined);
  group.addTool(liveComponent);
  let renders = 0;
  const original = settled.render.bind(settled);
  settled.render = (width) => { renders++; return original(width); };
  group.render(80);
  liveComponent.updateResult({ content: [{ type: "text", text: "partial" }], isError: false }, true);
  group.setMetadata({ durationMs: 5000 });
  group.render(80);
  assert.equal(renders, 1);
  settled.setExpanded(true);
  group.render(80);
  assert.equal(renders, 2);
  group.render(120);
  assert.equal(renders, 3);
  theme = { fg: theme.fg.bind(theme), bg: theme.bg.bind(theme), bold: theme.bold.bind(theme) };
  group.render(120);
  assert.equal(renders, 4);
  group.invalidate();
  group.render(120);
  assert.equal(renders, 5);
});

test("settled framed rows skip repeated styling while a sibling streams and parent metadata updates", () => {
  const base = currentTheme();
  let borders = 0;
  const recording: RunTheme = { fg: (color, text) => {
    if (color === "borderMuted" && text === "│") borders++;
    return base.fg(color, text);
  }, bg: base.bg.bind(base), bold: base.bold.bind(base) };
  const group = new RunGroup({ index: 1, live: true }, () => recording);
  const settled = group.addTool(tool("bash", {}, Array.from({ length: 100 }, (_, i) => `\x1b[32msettled ${i} 界\x1b[0m`).join("\n")));
  settled.setExpanded(true);
  const live = tool("bash", {}, undefined);
  group.addTool(live).setExpanded(true);
  let renders = 0;
  const render = settled.render.bind(settled);
  settled.render = (width) => { renders++; return render(width); };
  const first = group.render(120);
  const settledRows = group.childRows.find((row) => row.child === settled)!;
  const firstFrame = first.slice(settledRows.start, settledRows.start + settledRows.height);
  const before = borders;
  live.updateResult({ content: [{ type: "text", text: "partial sibling changed" }], isError: false }, true);
  group.setMetadata({ durationMs: 5000 });
  const next = group.render(120);
  const nextRows = group.childRows.find((row) => row.child === settled)!;
  assert.equal(renders, 1, "existing raw child cache still owns settled rendering");
  assert.deepEqual(next.slice(nextRows.start, nextRows.start + nextRows.height), firstFrame, "direct ANSI child frame bytes stay identical");
  assert.ok(next.join("").includes("5s"), "parent metadata remains fresh");
  assert.ok(borders - before < settledRows.height * 2, "unchanged settled rows must not repeat per-line frame styling");
});

function cacheParityFixture(Group: typeof RunGroup | typeof BaselineRunGroup) {
  let theme = currentTheme();
  const group = new Group({ index: 1, live: true, timestamp: start, durationMs: 1000 }, () => theme);
  const live = tool("bash", { command: "synthetic partial" });
  group.addTool(live).setExpanded(true);
  const c = tool("bash", { command: "synthetic settled" }, "\x1b[48;2;20;30;40m\x1b[32mANSI 界 é\x1b[0m\nsecond line");
  const settled = group.addTool(c, { timing: { timestamp: start, durationMs: 100 } });
  settled.setExpanded(true);
  const assistant = new Pi.AssistantMessageComponent(message("note first\nnote second", "thought body 界"));
  const note = group.addCommentary(assistant, { timestamp: start, durationMs: 100 });
  note.setGroupExpanded(true);
  const auxiliary = new Text("auxiliary first", 0, 0);
  group.addRow(auxiliary);
  return { group, c, settled, live, assistant, note, auxiliary, setTheme: (next: RunTheme) => { theme = next; } };
}
function cacheParitySnapshot(group: RunGroup | BaselineRunGroup, width: number) {
  const lines = group.render(width);
  return { lines, visibleWidths: lines.map(visibleWidth), counts: group.counts,
    rows: group.childRows.map((row) => ({ start: row.start, height: row.height, width: row.width, kind: row.child.kind })) };
}
for (const width of [1, 4, 20, 80, 120]) {
  test(`framed cache keeps row geometry and width bounds through state transitions at width ${width}`, async (t) => {
    let now = start;
    t.mock.method(Date, "now", () => now);
    const candidate = cacheParityFixture(RunGroup);
    const check = () => {
      const actual = cacheParitySnapshot(candidate.group, width);
      assert.ok(actual.visibleWidths.every((value) => value <= width));
      assert.deepEqual(cacheParitySnapshot(candidate.group, width), actual);
      return actual;
    };
    check();
    const previousStart = candidate.group.childRows.find((row) => row.child === candidate.settled)!.start;
    candidate.live.updateResult({ content: [{ type: "text", text: "partial grows\nline two\nline three" }], isError: false }, true);
    check();
    assert.ok(candidate.group.childRows.find((row) => row.child === candidate.settled)!.start > previousStart);
    candidate.c.updateResult({ content: [{ type: "text", text: "settled became partial\nnew line" }], isError: false }, true);
    check();
    candidate.c.updateResult({ content: [{ type: "text", text: "partial became settled\nfinal line" }], isError: true });
    check();
    candidate.c.updateArgs({ command: "arguments changed 界" });
    check();
    candidate.settled.setMetadata({ stopped: true, timing: { timestamp: start, durationMs: 321 } });
    check();
    candidate.group.setMetadata({ durationMs: 9000, outcome: "interrupted", tokens: { input: 1200, cache: 34000, output: 560 } });
    check();
    candidate.group.setLayerExpanded(false);
    check();
    candidate.group.setLayerExpanded(true);
    check();
    candidate.note.thoughtLines[0].setExpanded(true);
    check();
    candidate.group.setExpanded(false);
    check();
    candidate.group.setExpanded(true);
    check();
    candidate.assistant.updateContent(message("", "late thought"), true);
    check();
    candidate.assistant.updateContent(message("text arrived after thought-only", "late thought"), false);
    check();
    candidate.auxiliary.setText("auxiliary changed without invalidation to the group");
    check();
    now += 1000;
    const theme = currentTheme();
    const replacement: RunTheme = { fg: (color, text) => "\x1b[38;2;50;60;70m" + theme.fg(color, text), bg: theme.bg.bind(theme), bold: theme.bold.bind(theme) };
    candidate.setTheme(replacement);
    check();
    candidate.group.invalidate();
    check();
    await Promise.resolve();
    candidate.c.invalidate();
    check();
    candidate.group.removeChild(candidate.c);
    assert.equal((candidate.c as unknown as { contentBox: { paddingY: number } }).contentBox.paddingY, 1, "detach restores native padding");
    check();
    candidate.group.clear();
    assert.deepEqual(check(), { lines: [], visibleWidths: [], counts: { tools: 0, notes: 0, errors: 0, completedTools: 0 }, rows: [] });
  });
}

test("framed cache uses post-render revisions, normalized inner/outer widths and weak detach ownership", () => {
  const group = new RunGroup({ index: 1 }, currentTheme, true);
  const c = tool("bash", {}, "ANSI \x1b[32m界\x1b[0m body");
  const child = group.addTool(c); child.setExpanded(true);
  let renders = 0;
  const original = child.render.bind(child);
  child.render = (width) => { renders++; const lines = original(width); c.invalidate(); return lines; };
  group.render(80.9);
  const cache = (group as unknown as { cache: WeakMap<object, { width: number; frameWidth: number; revision: number; framedLines: string[] }> }).cache;
  const first = cache.get(child)!;
  assert.equal(first.revision, child.revision);
  assert.equal(first.width, 76); assert.equal(first.frameWidth, 80);
  group.render(80);
  assert.equal(renders, 1); assert.equal(cache.get(child)!.framedLines, first.framedLines);
  group.render(1); const narrow = { ...cache.get(child)! };
  group.render(4); const other = { ...cache.get(child)! };
  assert.equal(narrow.width, 1); assert.equal(other.width, 2);
  assert.equal(narrow.frameWidth, 1); assert.equal(other.frameWidth, 4);
  assert.notEqual(narrow.framedLines, other.framedLines);
  group.removeChild(c);
  assert.equal(cache.has(child), false, "removed native child releases cached frame even if caller retains its view");
});

test("native renderer asynchronous invalidation replaces settled framed bytes", async () => {
  const body = new Text("native before asynchronous invalidate", 0, 0);
  const c = tool("read", { path: "synthetic" }, "result", false, undefined, {
    renderCall: () => new Text("native read call", 0, 0), renderResult: () => body,
  });
  const group = new RunGroup({ index: 1 }, currentTheme, true);
  group.addTool(c).setExpanded(true);
  assert.ok(plain(group.render(80)).join("\n").includes("native before asynchronous invalidate"));
  await Promise.resolve().then(() => { body.setText("native after asynchronous invalidate"); c.invalidate(); });
  const updated = plain(group.render(80)).join("\n");
  assert.ok(updated.includes("native after asynchronous invalidate"));
  assert.ok(!updated.includes("native before asynchronous invalidate"));
});

test("failed framing never publishes a partial frame cache and later render recovers", () => {
  const base = currentTheme();
  let childReached = false, failOnce = true;
  const recording: RunTheme = { fg: (color, text) => {
    // OLD injection point: the borderMuted "│" rule, removed by Gate 1. NEW injection point: the Collapse footer,
    // the last framing step after child rows were rendered and their caches written. A failure there must not
    // leave a half-published frame behind (children cached, footer missing).
    if (childReached && failOnce && color === "muted" && text.startsWith("Collapse")) { failOnce = false; throw new Error("synthetic frame failure"); }
    return base.fg(color, text);
  }, bg: base.bg.bind(base), bold: base.bold.bind(base) };
  const group = new RunGroup({ index: 1 }, () => recording, true);
  const c = tool("bash", {}, "\x1b[32mstable ANSI body\x1b[0m");
  const child = group.addTool(c); child.setExpanded(true);
  const original = child.render.bind(child);
  child.render = (width) => { const lines = original(width); childReached = true; return lines; };
  assert.throws(() => group.render(80), /synthetic frame failure/);
  const cache = (group as unknown as { cache: WeakMap<object, { framedLines?: string[] }> }).cache;
  assert.equal(cache.get(child)?.framedLines, undefined);
  const expected = new RunGroup({ index: 1 }, () => base, true);
  expected.addTool(tool("bash", {}, "\x1b[32mstable ANSI body\x1b[0m")).setExpanded(true);
  assert.deepEqual(group.render(80), expected.render(80));
  const frame = cache.get(child)!.framedLines;
  const output = group.render(80); output.fill("caller mutation must not modify cached frames");
  assert.equal(cache.get(child)!.framedLines, frame);
  assert.deepEqual(group.render(80), expected.render(80));
});

test("grouped live timing freezes before a delayed first draw", (t) => {
  let now = start;
  t.mock.method(Date, "now", () => now);
  const group = new RunGroup({ index: 1 }, currentTheme, false);
  const c = tool("bash", { command: "echo x" });
  group.addTool(c);
  c.markExecutionStarted();
  now += 125;
  c.updateResult({ content: [{ type: "text", text: "x" }], isError: false });
  now += 5000;
  group.setLayerExpanded(true);
  assert.ok(plain(group.render(80)).some((line) => line.includes("1 line · 125ms")));
});

test("narrow widths wrap parent metadata, truncate calls and have no inner viewport", () => {
  const group = new RunGroup({ index: 123456, durationMs: 27000, timestamp: start }, currentTheme, true);
  group.addTool(tool("bash", { command: "a".repeat(110) }, "body"));
  for (const width of [20, 40, 79, 80, 120]) {
    const lines = group.render(width);
    assert.ok(lines.every((line) => visibleWidth(line) <= width));
    if (width < 80) assert.ok(plain(lines).some((line) => line.includes("…")));
    assert.equal(group.childRows[0].width, width - 4);
  }
  assert.ok(!group.children.some((child) => child.constructor.name === "ScrollView"));
});

test("auxiliary rows are uncounted and commentary-only runs show no frame", () => {
  const group = new RunGroup({ index: 1 }, currentTheme, true);
  group.addCommentary(new Pi.AssistantMessageComponent(message("Note")));
  assert.deepEqual(group.render(80), []);
  group.addTool(tool("bash", {}, "body"));
  const status = new Text("Status in order", 0, 0);
  group.addRow(status);
  assert.deepEqual(group.counts, { tools: 1, notes: 1, errors: 0, completedTools: 1 });
  assert.ok(plain(group.render(80)).some((line) => line.includes("Status in order")));
  status.setText("Updated status in order");
  assert.ok(plain(group.render(80)).some((line) => line.includes("Updated status in order")));
});

test("native edit/read and complete codemode output follow D10; flat output and exclusions stay unchanged", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "visor-group-native-"));
  try {
    await writeFile(join(cwd, "edit.txt"), "before\nend\n");
    const args = { path: "edit.txt", edits: [{ oldText: "before", newText: "after" }] };
    const definition = Pi.createEditToolDefinition(cwd);
    const edit = new Pi.ToolExecutionComponent("edit", "native-edit", args, {}, definition, ui, cwd);
    edit.setArgsComplete();
    const result = await definition.execute("native-edit", args, undefined, undefined, { cwd } as never);
    edit.updateResult({ ...result, isError: false });
    const flatBefore = plain(edit.render(80));
    const group = new RunGroup({ index: 1 }, currentTheme, true);
    const view = group.addTool(edit, { timing: { timestamp: start, durationMs: 56 } });
    view.setExpanded(true);
    const lines = plain(group.render(80));
    const call = lines.findIndex((line) => line.includes("Edit(edit.txt)"));
    assert.match(lines[call + 1], /Applied edit · 56ms/);
    assert.ok(lines.slice(call + 2).some((line) => /-1 before/.test(line)));
    assert.ok(lines.slice(call + 2).some((line) => /\+1 after/.test(line)));
    assert.ok(!lines.some((line) => /— \d\d:/.test(line)));
    for (let i = 0; i < 3; i++) { view.setExpanded(false); group.render(80); view.setExpanded(true); group.render(80); }
    const bashDefinition = Pi.createBashToolDefinition(cwd);
    const bashResult = await bashDefinition.execute("exit-fixture", { command: "printf 'failed fixture\\n'; exit 1" }, undefined, undefined, undefined as never);
    const failedBash = tool("bash", { command: "exit 1" });
    failedBash.updateResult({ ...bashResult, isError: true });
    group.addTool(failedBash, { timing: {} });
    assert.ok(plain(group.render(80)).some((line) => line.includes("  ✗ exit 1")));
    const read = tool("read", { path: "edit.txt" }, "native read body", false, undefined, Pi.createReadToolDefinition(cwd));
    group.addTool(read).setExpanded(true);
    assert.ok(plain(group.render(80)).some((line) => line.includes("native read body")));
    const write = tool("write", { path: "write.txt", content: "native write one\nnative write two" }, "Successfully wrote fixture", false, undefined, Pi.createWriteToolDefinition(cwd));
    group.addTool(write).setExpanded(true);
    assert.ok(plain(group.render(80)).some((line) => line.includes("native write two")));
    const code = tool("codemode", { code: 'text("last output");' });
    code.updateResult({ content: [{ type: "text", text: "Script completed" }, { type: "text", text: "last output" }], isError: false });
    group.addTool(code).setExpanded(true);
    assert.ok(plain(group.render(80)).some((line) => line.includes("last output") && !line.includes("Codemode")));
    view.setExpanded(false);
    group.removeChild(edit);
    assert.deepEqual(plain(edit.render(80)), flatBefore, "detaching restores flat AWE-1 shell");
    EXCLUDED.add("read");
    try {
      const excluded = tool("read", {}, "raw", false, undefined, { renderShell: "self", renderCall: () => new Text("native excluded", 0, 0), renderResult: () => new Text("native raw", 0, 0) });
      const before = plain(excluded.render(80));
      const excludedView = group.addTool(excluded);
      assert.deepEqual(plain(excludedView.render(80)), before);
    } finally { EXCLUDED.delete("read"); }
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

// ── Status block & left-bar footer ──
const click = (group: RunGroup, y: number, width: number, height: number) => group.handleMouse({
  type: "click", button: "left", x: 5, y, screenX: 5, screenY: y, width, height, shift: false, alt: false, ctrl: false });
function statusFixture(options: { errors?: number; live?: boolean; tokens?: { input: number; cache: number; output: number } } = {}) {
  const group = new RunGroup({ index: 3, timestamp: start, durationMs: 83000, live: options.live, tokens: options.tokens }, currentTheme, true);
  group.addCommentary(new Pi.AssistantMessageComponent(message("One note")), { timestamp: start });
  group.addTool(tool("bash", { command: "echo ok" }, "ok"), { timing: { timestamp: start } });
  for (let i = 0; i < (options.errors ?? 0); i++) group.addTool(tool("bash", { command: "false" }, "boom", true), { timing: {} });
  if (options.live) group.addTool(tool("bash", { command: "sleep 9" }), { timing: {} });
  return group;
}

for (const width of [110, 80]) {
  test(`header, collapse footer and collapsed view render consistent metadata at ${width} columns`, () => {
    const group = statusFixture({ errors: 1, tokens: { input: 1234, cache: 56000, output: 789 } });
    const lines = group.render(width);
    const header = lines.slice(0, 2);
    const footer = lines.at(-1)!;
    // OLD: "Worked · recovered" with a right-aligned wall clock; "│   " bar rows; "1 note"; "└ ▴ Collapse".
    // A failed tool does not fail the request; the wall clock belongs to the user component, not the title.
    // no note count; Gate 2 revision aligns the unindented "▴ Collapse" with the header arrow.
    // OLD: the title carried no clock. NEW (decision A): the clock is right-aligned, dim, on row 1 only.
    assert.match(stripTerminalSequences(header[0]).trimEnd(), /^▾ ● Run 3 · Completed$/);
    // OLD: "1m23s", "in 1.2K", "cache 56K". NEW (decisions C, E): "1m 23s", lowercase k.
    assert.match(stripTerminalSequences(header[1]), /^│ 1m 23s · 2 tools · 1 error · in 1\.2k · cache 56k · out 789 +$/);
    assert.equal(stripTerminalSequences(footer).trimEnd(), "▴ Collapse · Run 3");
    assert.ok(!plain(lines).join("\n").match(/End of run|Run in progress|kept open/));
    group.setLayerExpanded(false);
    const collapsed = group.render(width);
    assert.equal(collapsed.length, 2, "two header rows when collapsed");
    assert.equal(stripTerminalSequences(collapsed[1]), stripTerminalSequences(header[1]).replace(/^│/, " "));
    assert.equal(stripTerminalSequences(collapsed[0]), stripTerminalSequences(header[0]).replace("▾", "▸"));
    for (const line of [...lines, ...collapsed]) assert.equal(visibleWidth(line), width);
  });
}

test("errors and zero notes are hidden at zero; errors drawn in error colour otherwise", () => {
  const calls: Array<[string, string]> = [];
  const base = currentTheme();
  const recording: RunTheme = { fg: (color, text) => { calls.push([color, text]); return base.fg(color, text); }, bg: base.bg.bind(base), bold: base.bold.bind(base) };
  const clean = new RunGroup({ index: 1 }, () => recording, false);
  clean.addTool(tool("bash", {}, "ok"), { timing: {} });
  const cleanText = plain(clean.render(100)).join("\n");
  assert.ok(!cleanText.includes("error"));
  assert.ok(!cleanText.includes("note"));
  assert.ok(calls.some(([color, text]) => color === "muted" && text === "1 tool"));
  calls.length = 0;
  const failed = new RunGroup({ index: 1 }, () => recording, false);
  failed.addTool(tool("bash", {}, "no", true), { timing: {} });
  const failText = plain(failed.render(100)).join("\n");
  assert.ok(failText.includes("1 tool · 1 error"));
  assert.ok(!failText.includes("0 notes"));
  assert.ok(calls.some(([color, text]) => color === "error" && text === "1 error"));
});

test("tokens use clean in/cache/out labels and are omitted until the run has usage", () => {
  assert.ok(!plain(statusFixture().render(100)).join("\n").includes("in "));
  const text = plain(statusFixture({ tokens: { input: 1_234_567, cache: 999, output: 12_345 } }).render(100)).join("\n");
  assert.ok(text.includes("in 1.2m · cache 999 · out 12k"));
  assert.ok(!/[↑⚡↓]/.test(text));
});

test("while live the duration ticks and running tools are counted; a settled run drops the count", () => {
  const live = statusFixture({ live: true });
  // OLD row 2: "1m23s · 2 tools (1 running) · 1 note". NEW (Gate 1): duration · tools; running lives in the title.
  assert.ok(plain(live.render(100))[1].includes("1m 23s · 2 tools"));
  live.setMetadata({ durationMs: 84000 });
  assert.ok(plain(live.render(100))[1].includes("1m 24s · "));
  const settled = statusFixture();
  assert.ok(!plain(settled.render(100)).join("\n").includes("running"));
});

test("a narrow block wraps row 2 between segments with the bar indent and never clips a count", () => {
  const group = statusFixture({ errors: 2, tokens: { input: 1200, cache: 34000, output: 560 } });
  group.setMetadata({ outcome: "interrupted" });
  const lines = group.render(40);
  for (const line of lines) assert.ok(visibleWidth(line) <= 40);
  const firstChildRow = group.childRows[0].start;
  const rows = plain(lines).slice(0, firstChildRow);
  // OLD: row 2 wrapped onto several rows. NEW (Gate 1): row 2 stays one line; whole segments are dropped instead,
  // and status, tools and errors always survive.
  assert.equal(rows.length, 2, "row 2 stays a single line at 40 columns");
  assert.ok(rows[1].startsWith("│ "), "expanded metadata uses the continuous guide gutter");
  assert.match(rows[1], /2 errors/);
  assert.match(rows[1], /3 tools|\d+ tools?/);
  const tight = plain(statusFixture().render(24));
  // OLD: the wall clock stayed visible at 24 columns. NEW (Gate 1): the header has no clock; time is in row 2 only.
  assert.ok(tight.slice(0, 3).join(" ").includes("Run 3"));
  for (const line of statusFixture().render(24)) assert.ok(visibleWidth(line) <= 24);
  group.setLayerExpanded(false);
  // OLD: a collapsed run at 40 columns was a 4+ row framed box with bar rows. NEW (Gate 1): the collapsed header
  // is exactly the two header rows (no Collapse footer, no frame), and every row fits the width.
  const collapsedNarrow = plain(group.render(40));
  assert.equal(collapsedNarrow.length, 2, "collapsed run is the two header rows");
  // This fixture was marked interrupted above, so the title reads Interrupted.
  assert.match(collapsedNarrow[0], /^▸ ● Run 3 · Interrupted/);
  assert.ok(collapsedNarrow.every((line) => line.length <= 40));
});

test("the Collapse footer line is a click target that folds the run, like the header", () => {
  const probe = () => statusFixture({ tokens: { input: 1, cache: 2, output: 3 } });
  const lines = probe().render(80);
  const footerRow = lines.length - 1;
  // Gate 2 revision: no indent; the footer arrow aligns with the header arrow.
  assert.equal(stripTerminalSequences(lines[footerRow]).trimEnd(), "▴ Collapse · Run 3");
  const group = probe(); group.render(80);
  assert.ok(click(group, footerRow, 80, lines.length), "footer collapse row is clickable");
  assert.equal(group.expanded, false);
  const childProbe = probe(); childProbe.render(80);
  click(childProbe, childProbe.childRows[0].start, 80, lines.length);
  assert.equal(childProbe.expanded, true, "a child row toggles the child, not the box");
});

// ── Status block cost: settled blocks reused (GOL-545) ──
function recordingTheme() {
  const calls: Array<[string, string]> = [];
  const base = currentTheme();
  let theme: RunTheme = { fg: (color, text) => { calls.push([color, text]); return base.fg(color, text); }, bg: base.bg.bind(base), bold: base.bold.bind(base) };
  const built = (needle: string) => calls.filter(([, text]) => text === needle).length;
  return { calls, theme: () => theme, replace: () => { const previous = theme; theme = { fg: (c, t) => previous.fg(c, t), bg: previous.bg, bold: previous.bold }; }, built };
}
function settledRun(source: () => RunTheme, expanded = false) {
  const group = new RunGroup({ index: 4, timestamp: start, durationMs: 9000, tokens: { input: 5, cache: 6, output: 7 } }, source, expanded);
  group.addTool(tool("bash", {}, "ok"), { timing: {} });
  group.addTool(tool("bash", {}, "ok"), { timing: {} });
  return group;
}

test("an expanded run builds row 2 once for the status header", () => {
  const rec = recordingTheme();
  const group = settledRun(rec.theme, true);
  group.render(100);
  assert.equal(rec.built("2 tools"), 1, "one build of the counts in the header");
});

test("a settled run reuses its block across renders and rebuilds it on width, theme, status or invalidate", () => {
  const rec = recordingTheme();
  const group = settledRun(rec.theme);
  const first = group.render(100);
  assert.equal(rec.built("2 tools"), 1);
  assert.deepEqual(group.render(100), first, "reuse is byte-identical");
  assert.equal(rec.built("2 tools"), 1, "second render of a settled run builds nothing");
  group.render(90);
  assert.equal(rec.built("2 tools"), 2, "width change rebuilds");
  group.render(90);
  assert.equal(rec.built("2 tools"), 2);
  rec.replace();
  group.render(90);
  assert.equal(rec.built("2 tools"), 3, "a new theme object rebuilds");
  group.setMetadata({ tokens: { input: 5, cache: 6, output: 8 } });
  assert.match(plain(group.render(90))[1], /out 8/);
  assert.equal(rec.built("2 tools"), 4, "a changed token sum rebuilds");
  group.addTool(tool("bash", {}, "ok"), { timing: {} });
  assert.match(plain(group.render(90))[1], /3 tools/);
  group.invalidate();
  group.render(90);
  assert.equal(rec.built("3 tools"), 2, "invalidate drops the cached block");
});

test("a live run rebuilds its block every render", () => {
  const rec = recordingTheme();
  const group = new RunGroup({ index: 1, live: true, durationMs: 1000 }, rec.theme, false);
  group.addTool(tool("bash", {}));
  group.render(100); group.render(100);
  // OLD key "1 tool (1 running)": Gate 1 drops the running count from row 2 (Working is in the title). The
  // invariant is unchanged: a live block is rebuilt on every render.
  assert.equal(rec.built("1 tool"), 2);
});

test("row-1 display clock prefers request boundary and falls back to first observed member time", () => {
  const group = new RunGroup({ index: 1, timestamp: start }, currentTheme, true);
  assert.equal(group.model.displayTime, start, "missing request boundary falls back to observed member timestamp");
  group.setMetadata({ displayTime: start + 60_000 });
  group.setMetadata({ timestamp: start + 120_000, durationMs: 120_000 });
  assert.equal(group.model.displayTime, start + 60_000, "member time updates do not overwrite request display time");
  assert.equal(group.model.durationMs, 120_000, "duration facts remain independently sourced");
});
