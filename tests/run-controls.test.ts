import assert from "node:assert/strict";
import { before, test } from "node:test";
import * as Pi from "@earendil-works/pi-coding-agent";
import { Container, Text, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { RunGroup } from "../src/run-group.js";
import { RunGrouping, TranscriptGrouping, groupingForMode } from "../src/run-integration.js";
import { CommentaryRunChild } from "../src/run-child.js";
import { ThinkingManager } from "../src/thinking.js";
import { patchToolExecutionComponent } from "../src/tool-display.js";

const tm = await import(new URL("./modes/interactive/theme/theme.js", import.meta.resolve("@earendil-works/pi-coding-agent")).href);
Pi.initTheme("dark");
const theme = () => tm.theme;
const ui = { requestRender() {} } as never;
before(() => { assert.ok(patchToolExecutionComponent()); assert.ok(new ThinkingManager().installPatch()); });
function msg(text: string, thought = false) {
  return { role: "assistant", timestamp: 1000, stopReason: "toolUse", content: [
    ...(thought ? [{ type: "thinking", thinking: "reasoning body" }] : []),
    ...(text ? [{ type: "text", text }] : []), { type: "toolCall", id: "t", name: "bash", arguments: {} },
  ] } as never;
}
function tool(output = "body", error = false, id = "t") {
  const c = new Pi.ToolExecutionComponent("bash", id, { command: "printf x" }, {}, undefined, ui, process.cwd());
  c.updateResult({ content: [{ type: "text", text: output }], isError: error });
  return c;
}
function event(group: RunGroup, y: number, x = 5, width = 80): TuiMouseEvent {
  return { type: "click", button: "left", x, y, screenX: x, screenY: y, width, height: group.render(width).length, shift: false, alt: false, ctrl: false };
}
function fixture() {
  const group = new RunGroup({ index: 1, live: true }, theme);
  const note = group.addCommentary(new Pi.AssistantMessageComponent(msg("Commentary text", true)));
  const c = tool("x".repeat(160)); // Wraps cleanly into multiple rows inside innerWidth = 78.
  const view = group.addTool(c, { timing: {} });
  return { group, note, c, view };
}

test("native chrome/child/thought routing toggles once", () => {
  const { group, note, c, view } = fixture();
  const doc = new Container(); doc.addChild(group);
  let nativeCalls = 0;
  const target: any = { prototype: { handleViewportInput(this: any, data: string) {
    nativeCalls++;
    const match = /^\x1b\[<0;(\d+);(\d+)m$/.exec(data);
    if (!match) return;
    const x = Number(match[1]) - 1, y = Number(match[2]) - 1;
    return doc.handleMouse({ ...event(group, y, x), height: doc.render(80).length });
  } } };
  const scroll: any = { child: doc, scrollTop: 0, getContentWidth: (width: number) => width };
  const instance: any = Object.create(target.prototype);
  const paint = () => {
    const lines = doc.render(80);
    instance.currentLayout = { root: { scrollView: scroll, rect: { x: 0, y: 0, width: 80, height: lines.length }, scrollContentLines: lines } };
    instance.getPrimaryScrollView = () => scroll;
    instance.requestRender = () => {};
  };
  const click = (y: number, x = 5) => {
    paint(); instance.selectionAnchor = { row: y }; instance.selectionDragged = false;
    instance.handleViewportInput(`\x1b[<0;${x + 1};${y + 1}m`);
  };
  let changes = 0;
  const set = c.setExpanded.bind(c);
  c.setExpanded = (value) => { changes++; set(value); };
  group.render(80);
  click(group.childRows.find((row) => row.child === view)!.start);
  assert.equal((c as any).expanded, true); assert.equal(changes, 1);
  const open = group.render(80);
  const toolRows = group.childRows.find((row) => row.child === view)!;
  assert.ok(toolRows.height >= 4, "width-sensitive body really wraps inside the frame");
  click(toolRows.start + toolRows.height - 1);
  assert.equal((c as any).expanded, false); assert.equal(changes, 2);
  click(group.childRows.find((row) => row.child === note)!.start);
  assert.equal(note.expanded, true);
  group.render(80);
  const noteRows = group.childRows.find((row) => row.child === note)!;
  const thought = note.thoughtLayout(noteRows.width)[0];
  click(noteRows.start + thought.start);
  assert.equal(thought.component.expanded, true); assert.equal(note.expanded, true);
  group.applyAutoLayer(false); group.applyAutoLayer(true);
  assert.equal(group.expanded, true, "tool and Thought clicks do not lock a body-auto-collapsed parent");
  // Header closure/reopen keeps the child layers untouched.
  click(1); assert.equal(group.expanded, false); assert.equal(note.expanded, true);
  click(1); assert.equal(group.expanded, true); assert.equal(note.expanded, true);
  group.render(80);
  const painted = group.render(80);
  const chrome = painted.map((line, y) => ({ line, y })).filter(({ line, y }) =>
    y < 2 || line.includes("Collapse · Run")).map(({ y }) => y);
  for (const y of chrome) {
    group.setLayerExpanded(true); group.render(80); click(y);
    assert.equal(group.expanded, false, `chrome row ${y} toggles only layer 1`);
    group.applyAutoLayer(true);
    assert.equal(group.expanded, false, `chrome row ${y} closes persistently`);
  }
  group.setLayerExpanded(true); group.render(80);
  click(group.childRows.find((row) => row.child === view)!.start, 0);
  assert.equal(group.expanded, true, "child-region left bar columns are not parent chrome");
  assert.ok(nativeCalls > 0);
});

test("gap rows and left bar columns ignore clicks without changing touched or expansion", () => {
  const { group, note, view } = fixture(); group.render(80);
  const spans = group.childRows;
  const gap = spans[0].start + spans[0].height;
  assert.ok(gap < spans[1].start, "fixture contains a real inter-child gap");
  assert.equal(group.touched, false);
  for (const [y, x] of [[gap, 5], [spans[0].start, 0], [spans[0].start, 1], [spans[1].start, 0], [spans[1].start, 1]]) {
    assert.equal(group.handleMouse(event(group, y, x)), undefined);
    assert.equal(group.expanded, true); assert.equal(group.touched, false);
    assert.equal(note.expanded, false); assert.equal((view.component as any).expanded, false);
  }
  group.handleMouse(event(group, 1));
  assert.equal(group.expanded, false); assert.equal(group.touched, true);
});

test("Ctrl+O cascades to both layers and late children, with D12 thought-only/text meanings", () => {
  const { group, note, c } = fixture();
  const thinkingOnly = group.addCommentary(new Pi.AssistantMessageComponent(msg("", true)));
  group.setExpanded(true);
  assert.equal(group.expanded, true); assert.equal(note.expanded, true); assert.equal((c as any).expanded, true);
  assert.equal((note.component as any).__visorThinkExpanded, undefined, "text commentary thought is independent");
  assert.equal((thinkingOnly.component as any).__visorThinkExpanded, true);
  const lateTool = tool(); group.addTool(lateTool);
  const lateNote = group.addCommentary(new Pi.AssistantMessageComponent(msg("Late visible note")));
  const lateThought = group.addCommentary(new Pi.AssistantMessageComponent(msg("", true)));
  assert.equal((lateTool as any).expanded, true); assert.equal(lateNote.expanded, true);
  assert.equal((lateThought.component as any).__visorThinkExpanded, true);
  group.setExpanded(false);
  assert.equal(group.expanded, false); assert.equal(note.expanded, false); assert.equal((lateTool as any).expanded, false);
  assert.equal((thinkingOnly.component as any).__visorThinkExpanded, false);
  const lateClosed = tool(); group.addTool(lateClosed); group.applyAutoLayer(true);
  assert.equal(group.expanded, false, "Ctrl+O closed the parent explicitly");
  assert.equal((lateClosed as any).expanded, false, "late children inherit Ctrl+O close");
  const empty = new Pi.AssistantMessageComponent(msg(""));
  const evolving = group.addCommentary(empty);
  group.setExpanded(true);
  empty.updateContent(msg("Text arrived late"), true); group.render(80);
  assert.equal(evolving.expanded, true);
  assert.equal(group.counts.notes, 3);
});

test("D11 thought-only owns its own toggle", () => {
  const group = new RunGroup({ index: 1, live: true }, theme);
  const thought = group.addCommentary(new Pi.AssistantMessageComponent(msg("", true)));
  group.addTool(tool()); group.render(80);
  const row = group.childRows.find((entry) => entry.child === thought)!;
  group.handleMouse(event(group, row.start));
  assert.equal(thought.thoughtLines[0].expanded, true); assert.equal(group.counts.notes, 0);
  assert.equal(thought.expanded, false);
});

test("per-frame settlement preserves the existing parent layer", () => {
  const cases: Array<[string, { error?: boolean; touched?: boolean; closed?: boolean; interrupted?: boolean }, boolean]> = [
    ["success", {}, true],
    ["touched-open", { touched: true }, true],
    ["touched-closed", { touched: true, closed: true }, false],
    ["error-open", { error: true }, true],
    ["error-closed", { error: true, closed: true }, false],
    ["interrupted-open", { interrupted: true }, true],
    ["interrupted-closed", { interrupted: true, closed: true }, false],
  ];
  for (const [state, o, expectedOpen] of cases) {
    const group = new RunGroup({ index: 1, live: true, outcome: o.interrupted ? "interrupted" : "completed" }, theme);
    group.addTool(tool("body", !!o.error));
    if (o.touched) group.markTouched();
    if (o.closed) group.setLayerExpanded(false);
    group.settle();
    assert.equal(group.expanded, expectedOpen, state);
    if (state === "success") { group.setLayerExpanded(true); group.settle(); assert.equal(group.expanded, true, "settlement runs only once"); }
  }
});

test("D12 later abort never relabels earlier closed success/touched/error frames", () => {
  const chat = new Container(); const controller = new TranscriptGrouping(chat, theme, () => {});
  assert.ok(controller.install()); controller.begin();
  const frames: RunGroup[] = [];
  for (const state of ["success", "touched", "error", "current"]) {
    if (frames.length) controller.boundary();
    const note = new Pi.AssistantMessageComponent(msg("Note")); chat.addChild(note);
    const c = new Pi.ToolExecutionComponent("bash", `d12-${state}`, {}, {}, undefined, { requestRender() {} } as never, process.cwd());
    c.updateResult({ content: [{ type: "text", text: "body" }], isError: state === "error" }); chat.addChild(c);
    const group = controller.current!.group;
    if (state === "touched") { group.markTouched(); group.setLayerExpanded(false); }
    frames.push(group);
  }
  frames[3].setLayerExpanded(false);
  controller.stopPending(frames[3].children);
  controller.finish();
  // Finishing does not change the earlier success layer.
  assert.equal(frames[0].expanded, true); assert.equal(frames[1].expanded, false);
  assert.equal(frames[2].expanded, true, "failed frame keeps its layer open");
  assert.equal(frames[3].expanded, false);
  // OLD wording "Stopped". NEW (architecture v3 §2): a user stop (stopPending) is "Cancelled"; "Interrupted" is reserved
  // for process/session interruption. Earlier closed frames keep their own words.
  for (let i = 0; i < 3; i++) assert.ok(!frames[i].render(120).join("").includes("Cancelled"));
  assert.ok(frames[3].render(120).join("").includes("Cancelled"));
  assert.equal(frames[3].counts.errors, 0); controller.dispose();
});

test("native thinking/output-padding scans, Ctrl+O and abort API reach nested members", async () => {
  const proto = Pi.InteractiveMode.prototype as any;
  const chat = new Container();
  let aborted = 0;
  const mode: any = { chatContainer: chat, pendingTools: new Map(), pendingMessagesContainer: new Container(), outputPad: 1, hideThinkingBlock: true,
    ui: { requestRender() {} }, loadedResourcesContainer: new Container(), toolOutputExpanded: false,
    handleEvent: async () => {}, addMessageToChat() {}, renderSessionItems() {}, addCustomEntryToChat() {}, showStatus: proto.showStatus,
    updateThinkingBlockVisibility: proto.updateThinkingBlockVisibility, setToolsExpanded: proto.setToolsExpanded,
    session: { abort: async () => { aborted++; } },
  };
  const service = new RunGrouping(); service.capture(mode, { theme: theme(), notify() {} });
  const controller = groupingForMode(mode)!; controller.begin();
  const note = new Pi.AssistantMessageComponent(msg("Nested note", true)); chat.addChild(note);
  const c = tool(); chat.addChild(c); mode.pendingTools.set("t", c);
  const final = new Pi.AssistantMessageComponent({ ...(msg("Final") as any), content: [{ type: "text", text: "Final native" }], stopReason: "stop" });
  controller.endAssistant(note, { role: "assistant", stopReason: "toolUse", timestamp: 1000 });
  chat.addChild(final);
  mode.setToolsExpanded(true);
  assert.equal(controller.frames[0].group.expanded, true);
  assert.equal((controller.frames[0].group.entries[0] as CommentaryRunChild).expanded, true);
  mode.hideThinkingBlock = false; mode.updateThinkingBlockVisibility();
  assert.equal((note as any).hideThinkingBlock, true, "managed visor placeholder path remains authoritative");
  mode.outputPad = 2;
  assert.equal((note as any).outputPad, 2);
  final.setOutputPad(2); // the original direct-child callback still owns native final siblings
  assert.equal((final as any).outputPad, 2);
  await mode.session.abort(); assert.equal(aborted, 1);
  controller.finish(); assert.equal(controller.frames[0].group.counts.errors, 0);
  assert.ok(controller.frames[0].group.render(120).join("").includes("Cancelled"));
  service.dispose(); assert.equal(mode.outputPad, 2);
});

test("errors settle collapsed; clicking red error badge opens error-only view while normal clicks open full view", () => {
  const strip = (s: string) => s.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
  const group = new RunGroup({ index: 1, live: true, durationMs: 5000 }, theme);
  const ok = tool("ok line 1\nok line 2", false);
  const failOut = Array.from({ length: 20 }, (_, i) => `err line ${i + 1}`).join("\n");
  const err = tool(failOut, true);
  const okView = group.addTool(ok);
  const errView = group.addTool(err);
  group.settle();
  // OLD: "error runs collapse by default until inspected". NEW: a run with a failed tool keeps its layer open.
  assert.equal(group.expanded, true, "failed run keeps its layer open after settle");
  assert.equal((ok as any).expanded, false);
  assert.equal((err as any).expanded, false);

  const collapsed = group.render(100);
  const row2Plain = strip(collapsed[1]);
  const errX = row2Plain.indexOf("1 error") + 1;
  assert.ok(errX > 4);

  // Clicking the red `1 error` hotspot opens errors-only view and focuses the failed tool.
  group.handleMouse(event(group, 1, errX, 100));
  assert.equal(group.expanded, true);
  assert.equal(group.errorFilter, true);
  assert.equal((err as any).expanded, true, "failed tool is focused in errors-only mode");
  const filteredLines = group.render(100);
  const filteredText = filteredLines.map(strip).join("\n");
  assert.ok(filteredText.includes("Collapse · Run 1 (errors only)"));
  assert.ok(filteredText.includes("last 10/20 lines (click for all)"));
  assert.ok(!filteredText.includes("err line 1\n"));
  assert.ok(filteredText.includes("err line 20"));
  assert.ok(!group.childRows.some((r) => r.child === okView), "successful tools are filtered out");
  assert.equal(errView.presentation.errorTruncated, true);

  // First click on truncated error expands all lines; second collapses tool.
  const errRow = group.childRows.find((r) => r.child === errView)!;
  group.handleMouse(event(group, errRow.start, 5, 100));
  const full = group.render(100).map(strip).join("\n");
  assert.equal((err as any).expanded, true);
  assert.equal(errView.presentation.errorFocus, false);
  assert.ok(full.includes("err line 1\n") || full.includes("err line 1"));
  assert.ok(!full.includes("click for all"));
  group.handleMouse(event(group, errRow.start, 5, 100));
  assert.equal((err as any).expanded, false);

  // Clicking `1 error` while already in error-only mode collapses back.
  group.render(100);
  group.handleMouse(event(group, 1, errX, 100));
  assert.equal(group.expanded, false);
  assert.equal(group.errorFilter, false);

  // Ordinary click anywhere outside `1 error` (e.g. Row 1) expands ALL tools.
  group.handleMouse(event(group, 0, 5, 100));
  const reopenedLines = group.render(100);
  assert.equal(group.expanded, true);
  assert.equal(group.errorFilter, false);
  assert.ok(group.childRows.some((r) => r.child === okView), "ordinary click reveals all tools");
  assert.ok(!strip(reopenedLines.at(-1)!).includes("errors only"));
});

// Architecture v3 §3 (replaces the v2 "tentative collapse on streamed prose" test).
// OLD: streamed final prose collapsed a live Run; a following tool reopened it.
// NEW: streamed prose never changes the Run layer; only agent_settled may collapse it, once.
test("settlement keeps an open Run open without a body transition", () => {
  const chat = new Container();
  const controller = new TranscriptGrouping(chat, theme, () => {});
  assert.ok(controller.install());
  controller.begin();
  chat.addChild(tool("step 1", false));
  const group = controller.current!.group;
  assert.equal(group.expanded, true);

  controller.finish();
  assert.equal(group.expanded, true);
  // A later explicit user action is not overridden by a second settle.
  group.setLayerExpanded(true);
  group.settle();
  assert.equal(group.expanded, true, "settle runs once per frame");
  controller.dispose();
});

function stripTerminal(s: string): string {
  return s.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
}

test("/visor controlGroups supports toggle, open, close, and errors", () => {
  const chat = new Container();
  const controller = new TranscriptGrouping(chat, theme, () => {});
  assert.ok(controller.install());
  controller.begin();
  chat.addChild(tool("ok", false));
  controller.boundary();
  const err = tool("boom\nExit code: 1", true, "second-tool");
  chat.addChild(err);
  controller.finish();
  assert.equal(controller.frames[0].group.expanded, true);
  assert.equal(controller.frames[1].group.expanded, true, "failed frame keeps its layer open");
  assert.equal(controller.controlGroups("open"), 2);
  assert.equal(controller.frames[0].group.expanded, true);
  assert.equal(controller.frames[1].group.expanded, true);
  assert.equal(controller.controlGroups("close"), 2);
  assert.equal(controller.frames[0].group.expanded, false);
  assert.equal(controller.frames[1].group.expanded, false);
  assert.equal(controller.controlGroups("errors"), 2);
  assert.equal(controller.frames[0].group.expanded, false);
  assert.equal(controller.frames[1].group.expanded, true);
  assert.equal(controller.frames[1].group.errorFilter, true);
  assert.equal((err as any).expanded, true);
  assert.equal(controller.controlGroups("toggle"), 1);
  assert.equal(controller.frames[1].group.expanded, false);
  controller.dispose();
});

test("Column-2 alignment: outputPad promotes 1->2, frame thought rows stay at Col 2, and standalone showStatus indents by 2", () => {
  const proto = Pi.InteractiveMode.prototype as any;
  const chat = new Container();
  const mode: any = { chatContainer: chat, pendingTools: new Map(), pendingMessagesContainer: new Container(), outputPad: 1, hideThinkingBlock: true,
    ui: { requestRender() {} }, loadedResourcesContainer: new Container(), toolOutputExpanded: false,
    handleEvent: async () => {}, addMessageToChat() {}, renderSessionItems() {}, addCustomEntryToChat() {}, showStatus: proto.showStatus,
    updateThinkingBlockVisibility: proto.updateThinkingBlockVisibility, setToolsExpanded: proto.setToolsExpanded,
    session: { abort: async () => {} },
  };
  const service = new RunGrouping();
  service.capture(mode, { theme: theme(), notify() {} });
  assert.equal(mode.outputPad, 2, "RunGrouping.capture promotes Pi default outputPad 1 -> 2");
  mode.outputPad = 1;
  assert.equal(mode.outputPad, 2, "re-assigning Pi default 1 preserves Column-2 alignment");

  const controller = groupingForMode(mode)!;
  controller.begin();
  const thoughtOnly = new Pi.AssistantMessageComponent(msg("", true));
  thoughtOnly.setOutputPad(mode.outputPad);
  chat.addChild(thoughtOnly);
  const c1 = tool("first", false);
  chat.addChild(c1);
  mode.pendingTools.set("t1", c1);
  controller.endAssistant(thoughtOnly, { role: "assistant", stopReason: "toolUse", timestamp: 900 });

  const note = new Pi.AssistantMessageComponent(msg("Grouped note", true));
  note.setOutputPad(mode.outputPad);
  chat.addChild(note);
  const c2 = tool("second", false);
  chat.addChild(c2);
  mode.pendingTools.set("t2", c2);
  controller.endAssistant(note, { role: "assistant", stopReason: "toolUse", timestamp: 1000 });
  controller.finish();
  controller.controlGroups("open");

  const collapsedNoteLines = controller.frames[0].group.render(80).map(stripTerminal).map((l) => l.trimEnd());
  assert.ok(collapsedNoteLines.some((l) => l.startsWith("▾ ● Run 1")), "Run header dot aligns at Column 2");
  // Gate 2 revision: the guide replaces only column zero, preserving content at Column 2.
  assert.ok(collapsedNoteLines.some((l) => l.startsWith("│ ● ")), "Tool dot aligns at Column 2");
  assert.ok(collapsedNoteLines.some((l) => l.startsWith("│ ● Commentary")), `collapsed commentary aligns at Column 2, got: ${JSON.stringify(collapsedNoteLines)}`);

  controller.frames[0].group.setExpanded(true);
  const groupLines = controller.frames[0].group.render(80).map(stripTerminal).map((l) => l.trimEnd());
  const framedThoughtRows = groupLines.filter((l) => l.includes("● Thought"));
  assert.equal(framedThoughtRows.length, 2, `renders both thought-only row and note thought line, got: ${JSON.stringify(groupLines)}`);
  assert.ok(framedThoughtRows[0].startsWith("│ ● Thought"), `thought-only row must align at Column 2, got: ${JSON.stringify(framedThoughtRows[0])}`);
  assert.ok(framedThoughtRows[1].startsWith("│   ● Thought"), `commentary thought must indent 2 spaces under Commentary, got: ${JSON.stringify(framedThoughtRows[1])}`);
  assert.ok(groupLines.some((l) => l.startsWith("│   Grouped note")), `commentary text indents 2 spaces under Commentary, got: ${JSON.stringify(groupLines)}`);

  const final = new Pi.AssistantMessageComponent({
    ...(msg("Final reply") as any),
    content: [{ type: "thinking", thinking: "standalone thought" }, { type: "text", text: "Final reply" }],
    stopReason: "stop",
  });
  final.setOutputPad(mode.outputPad);
  chat.addChild(final);
  const stripAll = (s: string) => stripTerminal(s).replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "");
  const finalLines = final.render(80).map(stripAll).map((l) => l.trimEnd());
  assert.ok(finalLines.some((l) => l.startsWith("  ● Thought")), `standalone thought aligns at Column 2, got: ${JSON.stringify(finalLines)}`);
  assert.ok(finalLines.some((l) => l.startsWith("  Final reply")), `standalone reply aligns at Column 2, got: ${JSON.stringify(finalLines)}`);

  mode.showStatus("Resumed session");
  const statusChild = chat.children[chat.children.length - 1]!;
  const statusLines = statusChild.render(80).map(stripAll).map((l) => l.trimEnd());
  assert.ok(statusLines.some((l) => l.startsWith("  Resumed session")), `standalone showStatus aligns at Column 2, got: ${JSON.stringify(statusLines)}`);

  service.dispose();
});
