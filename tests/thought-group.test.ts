import assert from "node:assert/strict";
import test from "node:test";
import * as Pi from "@earendil-works/pi-coding-agent";
import { Container, stripTerminalSequences, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { TranscriptGrouping } from "../src/run-integration.js";
import { RunGroup } from "../src/run-group.js";
import { ThoughtGroup } from "../src/thought-group.js";
import { patchToolExecutionComponent } from "../src/tool-display.js";
import { ThinkingManager } from "../src/thinking.js";

const themeModule = await import(new URL("./modes/interactive/theme/theme.js", import.meta.resolve("@earendil-works/pi-coding-agent")).href);
Pi.initTheme("dark");
const ui = { requestRender() {} } as never;
patchToolExecutionComponent();
new ThinkingManager().installPatch();

const assistantMsg = (content: Array<Record<string, unknown>>, stopReason = "toolUse") =>
  ({ role: "assistant", content, stopReason, timestamp: 1000, api: "fixture", provider: "fixture", model: "fixture" }) as never;

const textBlock = (text: string) => ({ type: "text", text });
const thoughtBlock = (thinking: string) => ({ type: "thinking", thinking });

function makeTool(id: string, isError = false) {
  const c = new Pi.ToolExecutionComponent("bash", id, { command: "echo ok" }, {}, undefined, ui, process.cwd());
  c.markExecutionStarted();
  c.updateResult({ content: [{ type: "text", text: isError ? "boom" : "ok" }], isError });
  return c;
}

function clickAt(x: number, y: number, width: number, height: number): TuiMouseEvent {
  return {
    type: "click",
    button: "left",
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

test("standalone thoughts: 1 stays unwrapped, 2+ wrap into ThoughtGroup and auto-collapse on prose/finish", () => {
  const chat = new Container();
  const grouping = new TranscriptGrouping(chat, () => themeModule.theme, () => {}, () => 1_000, undefined, undefined, () => 2);
  assert.ok(grouping.install());
  try {
    grouping.begin();
    grouping.beforeMessage({ role: "user", timestamp: 1_000 });
    chat.addChild(new Pi.UserMessageComponent("think a lot", undefined, 2));

    const t1 = new Pi.AssistantMessageComponent(assistantMsg([thoughtBlock("first thought body")]), true, undefined, undefined, 2);
    chat.addChild(t1);
    assert.equal(chat.children.some((c) => c instanceof ThoughtGroup), false, "single thought stays unwrapped");

    const t2 = new Pi.AssistantMessageComponent(assistantMsg([thoughtBlock("second thought body")]), true, undefined, undefined, 2);
    chat.addChild(t2);
    const tg = chat.children.find((c): c is ThoughtGroup => c instanceof ThoughtGroup);
    assert.ok(tg, "2nd consecutive standalone thought wraps into ThoughtGroup");
    assert.equal(tg.count, 2);
    assert.equal(tg.expanded, false, "ThoughtGroup starts collapsed by default");

    const t3 = new Pi.AssistantMessageComponent(assistantMsg([thoughtBlock("third thought body")]), true, undefined, undefined, 2);
    chat.addChild(t3);
    assert.equal(tg.count, 3);

    const collapsedLines = tg.render(80).map(stripTerminalSequences);
    assert.equal(collapsedLines.length, 1);
    assert.match(collapsedLines[0], /^▸ ● 3 thoughts/);

    // Prose arrival keeps ThoughtGroup collapsed
    const prose = new Pi.AssistantMessageComponent(assistantMsg([textBlock("Here is my answer.")], "stop"), true, undefined, undefined, 2);
    chat.addChild(prose);
    assert.equal(tg.expanded, false);

    // Clicking row 0 expands to 1 header + 3 tight rows + bottom Collapse
    assert.equal(tg.handleMouse(clickAt(2, 0, 80, 1))?.handled, true);
    assert.equal(tg.expanded, true);
    const expandedLines = tg.render(80).map(stripTerminalSequences);
    assert.equal(expandedLines.length, 5, "1 header + 3 tight-stacked thought rows + bottom Collapse");
    assert.match(expandedLines[0], /^▾ ● 3 thoughts/);
    assert.match(expandedLines[1], /^│ ● Thought/);
    assert.match(expandedLines[2], /^│ ● Thought/);
    assert.match(expandedLines[3], /^│ ● Thought/);
    assert.match(expandedLines[4], /^▴ Collapse/);
    // Collapse back before testing child click below
    assert.equal(tg.handleMouse(clickAt(2, 0, 80, 5))?.handled, true);
    assert.equal(tg.expanded, false);

    // Mouse click on row 0 re-expands, click on child row toggles child ThoughtLine without collapsing group
    assert.equal(tg.handleMouse(clickAt(2, 0, 80, 1))?.handled, true);
    assert.equal(tg.expanded, true);
    const openHeight = tg.render(80).length;
    assert.equal(tg.handleMouse(clickAt(4, 1, 80, openHeight))?.handled, true);
    assert.equal(tg.expanded, true, "clicking child thought row does not collapse group");
    assert.equal(tg.thoughtLines()[0].expanded, true, "clicked child thought expands");

    // Clicking bottom ▴ Collapse row collapses the group, then re-open to verify manual override on finish
    const expandedWithBodyHeight = tg.render(80).length;
    assert.equal(tg.handleMouse(clickAt(2, expandedWithBodyHeight - 1, 80, expandedWithBodyHeight))?.handled, true);
    assert.equal(tg.expanded, false, "clicking bottom Collapse row collapses ThoughtGroup");
    assert.equal(tg.handleMouse(clickAt(2, 0, 80, 1))?.handled, true);
    assert.equal(tg.expanded, true);

    // Manual override respected on finish()
    grouping.finish();
    assert.equal(tg.expanded, true, "manual toggle is preserved across finish()");
  } finally {
    grouping.dispose();
  }
});

test("leading thoughts (1 or ThoughtGroup) are adopted into RunGroup before first tool with 0 blank rows", () => {
  const chat = new Container();
  const grouping = new TranscriptGrouping(chat, () => themeModule.theme, () => {}, () => 1_000, undefined, undefined, () => 2);
  assert.ok(grouping.install());
  try {
    grouping.begin();
    grouping.beforeMessage({ role: "user", timestamp: 1_000 });
    chat.addChild(new Pi.UserMessageComponent("run tools", undefined, 2));

    const th1 = new Pi.AssistantMessageComponent(assistantMsg([thoughtBlock("plan step 1")]), true, undefined, undefined, 2);
    const th2 = new Pi.AssistantMessageComponent(assistantMsg([thoughtBlock("plan step 2")]), true, undefined, undefined, 2);
    chat.addChild(th1);
    chat.addChild(th2);
    assert.ok(chat.children.some((c) => c instanceof ThoughtGroup), "2 leading thoughts form ThoughtGroup before tool");

    const tool1 = makeTool("t1");
    chat.addChild(tool1);
    assert.equal(chat.children.some((c) => c instanceof ThoughtGroup), false, "ThoughtGroup is drained & removed on tool arrival");
    assert.equal(grouping.frames.length, 1);
    const group = grouping.frames[0].group;
    assert.equal(group.children.length, 3, "2 leading thoughts + 1 tool inside RunGroup");
    assert.equal(group.children[0], th1);
    assert.equal(group.children[1], th2);
    assert.equal(group.children[2], tool1);

    // Mid-run pure thought also stacks with 0 blank rows
    const th3 = new Pi.AssistantMessageComponent(assistantMsg([thoughtBlock("mid-run thought")]), true, undefined, undefined, 2);
    chat.addChild(th3);
    const tool2 = makeTool("t2");
    chat.addChild(tool2);

    const lines = group.render(80).map(stripTerminalSequences).map((l) => l.trimEnd());
    const t1Row = lines.findIndex((l) => l.includes("● Thought"));
    assert.ok(t1Row > 0);
    // 0 blank rows between thought1 -> thought2 -> tool1
    assert.match(lines[t1Row], /^│ ● Thought/);
    assert.match(lines[t1Row + 1], /^│ ● Thought/);
    assert.match(lines[t1Row + 2], /^│ ● Bash/);
    // No blank spacer line between tool1 footer and thought3, nor between thought3 and tool2
    const th3Row = lines.findIndex((l, idx) => idx > t1Row + 2 && l.includes("● Thought"));
    assert.ok(th3Row > t1Row + 2);
    assert.notEqual(lines[th3Row - 1].trim(), "│", "0 blank rows before mid-run thought");
    assert.match(lines[th3Row + 1], /^│ ● Bash/, "0 blank rows between mid-run thought and next tool");
  } finally {
    grouping.dispose();
  }
});

test("mid-stream prose ejects assistant component from ThoughtGroup back to top level", () => {
  const chat = new Container();
  const grouping = new TranscriptGrouping(chat, () => themeModule.theme, () => {}, () => 1_000, undefined, undefined, () => 2);
  assert.ok(grouping.install());
  try {
    grouping.begin();
    const th1 = new Pi.AssistantMessageComponent(assistantMsg([thoughtBlock("t1")]), true, undefined, undefined, 2);
    const streamingMsg = assistantMsg([thoughtBlock("t2")], "stop");
    const th2 = new Pi.AssistantMessageComponent(streamingMsg, true, undefined, undefined, 2);
    chat.addChild(th1);
    chat.addChild(th2);
    assert.ok(chat.children.some((c) => c instanceof ThoughtGroup));

    // Streaming component later receives visible text
    (streamingMsg as unknown as { content: unknown[] }).content.push(textBlock("Visible prose arrived!"));
    grouping.onVisibleBody(th2, streamingMsg);

    assert.equal(chat.children.some((c) => c instanceof ThoughtGroup), false, "single remaining thought unwraps");
    assert.deepEqual(chat.children, [th1, th2]);
  } finally {
    grouping.dispose();
  }
});

test("tool groups with errors auto-collapse on prose, boundary, and finish, and dispose() flattens ThoughtGroup", () => {
  const chat = new Container();
  const grouping = new TranscriptGrouping(chat, () => themeModule.theme, () => {}, () => 1_000, undefined, undefined, () => 2);
  assert.ok(grouping.install());

  grouping.begin();
  const errTool1 = makeTool("e1", true);
  chat.addChild(errTool1);
  assert.equal(grouping.frames[0].group.expanded, true);

  // Prose collapses even when the tool group has errors
  chat.addChild(new Pi.AssistantMessageComponent(assistantMsg([textBlock("Retrying after error.")]), true, undefined, undefined, 2));
  assert.equal(grouping.frames[0].group.expanded, false, "error tool group auto-collapses on prose");

  // Second error tool group auto-collapses on finish()
  const errTool2 = makeTool("e2", true);
  chat.addChild(errTool2);
  assert.equal(grouping.frames[1].group.expanded, true);

  // Trailing 2 thoughts form a ThoughtGroup that auto-collapses on finish()
  const trailing1 = new Pi.AssistantMessageComponent(assistantMsg([thoughtBlock("after 1")]), true, undefined, undefined, 2);
  const trailing2 = new Pi.AssistantMessageComponent(assistantMsg([thoughtBlock("after 2")]), true, undefined, undefined, 2);
  grouping.boundary();
  chat.addChild(trailing1);
  chat.addChild(trailing2);
  const tg = chat.children.find((c): c is ThoughtGroup => c instanceof ThoughtGroup);
  assert.ok(tg);

  grouping.finish();
  assert.equal(grouping.frames[1].group.expanded, false, "error tool group auto-collapses on finish");
  assert.equal(tg.expanded, false, "trailing ThoughtGroup auto-collapses on finish");

  // dispose() restores all components flat into chat.children
  grouping.dispose();
  assert.equal(chat.children.some((c) => c instanceof RunGroup || c instanceof ThoughtGroup), false);
  assert.ok(chat.children.includes(errTool1));
  assert.ok(chat.children.includes(errTool2));
  assert.ok(chat.children.includes(trailing1));
  assert.ok(chat.children.includes(trailing2));
});

test("post-tool pure thoughts stay inside RunGroup even after toolCall message_end, and 1-thought wrapper never renders", () => {
  const chat = new Container();
  const grouping = new TranscriptGrouping(chat, () => themeModule.theme, () => {}, () => 1_000, undefined, undefined, () => 2);
  assert.ok(grouping.install());
  try {
    grouping.begin();
    // Tool still running when its assistant toolCall message ends (no visible text).
    const runningTool = new Pi.ToolExecutionComponent("bash", "t-run", { command: "sleep 1" }, {}, undefined, ui, process.cwd());
    runningTool.markExecutionStarted();
    chat.addChild(runningTool);
    grouping.onAssistantBody(assistantMsg([{ type: "toolCall", id: "t-run", name: "bash", arguments: {} }]));
    assert.equal(grouping.current?.acceptsRows, true, "toolCall-only message_end must not close acceptsRows");

    // Tool completes, then 2 pure thoughts arrive -> both must enter the same RunGroup and share its Collapse.
    runningTool.updateResult({ content: [{ type: "text", text: "ok" }], isError: false });
    const after1 = new Pi.AssistantMessageComponent(assistantMsg([thoughtBlock("post-tool 1")]), true, undefined, undefined, 2);
    const after2 = new Pi.AssistantMessageComponent(assistantMsg([thoughtBlock("post-tool 2")]), true, undefined, undefined, 2);
    chat.addChild(after1);
    chat.addChild(after2);
    assert.equal(chat.children.some((c) => c instanceof ThoughtGroup), false, "post-tool thoughts must not leak into a separate ThoughtGroup");
    assert.equal(grouping.frames[0].group.children.length, 3);
    const runLines = grouping.frames[0].group.render(80).map(stripTerminalSequences);
    assert.match(runLines.at(-1)!, /^▴ Collapse/, "RunGroup shares one bottom Collapse for tools and post-tool thoughts");

    // Empty assistant shell after a single standalone thought must never render `1 thought`.
    grouping.boundary();
    const soloThought = new Pi.AssistantMessageComponent(assistantMsg([thoughtBlock("solo")]), true, undefined, undefined, 2);
    const emptyShell = new Pi.AssistantMessageComponent(assistantMsg([], "toolUse"), true, undefined, undefined, 2);
    chat.addChild(soloThought);
    chat.addChild(emptyShell);
    // Even before endAssistant prunes it, ThoughtGroup renders single thought directly without `1 thought`.
    const renderedBefore = chat.render(80).map(stripTerminalSequences).join("\n");
    assert.equal(renderedBefore.includes("1 thought"), false, "ThoughtGroup must never render 1 thought");
    assert.equal(renderedBefore.includes("● Thought"), true);

    // endAssistant prunes the empty shell and unwraps the remaining single thought.
    grouping.endAssistant(emptyShell, assistantMsg([], "toolUse"));
    assert.equal(chat.children.some((c) => c instanceof ThoughtGroup), false, "empty shell pruned and single thought unwrapped");
  } finally {
    grouping.dispose();
  }
});

test("error/aborted AssistantMessageComponent is never swallowed and /visor controls ThoughtGroup", () => {
  const chat = new Container();
  const grouping = new TranscriptGrouping(chat, () => themeModule.theme, () => {}, () => 1_000, undefined, undefined, () => 2);
  assert.ok(grouping.install());
  try {
    grouping.begin();
    // 1. Error assistant message during an active RunGroup stays at top level.
    const tool = makeTool("t-err-ctx");
    chat.addChild(tool);
    const errMsg = { ...assistantMsg([], "error"), errorMessage: "API rate limit" } as never;
    const errComp = new Pi.AssistantMessageComponent(errMsg, true, undefined, undefined, 2);
    chat.addChild(errComp);
    assert.equal(chat.children.includes(errComp), true, "error AssistantMessageComponent stays at top level");

    // 2. Streaming assistant message that fails at endAssistant is ejected out of ThoughtGroup.
    grouping.boundary();
    const th1 = new Pi.AssistantMessageComponent(assistantMsg([thoughtBlock("t1")]), true, undefined, undefined, 2);
    const streamingFail = new Pi.AssistantMessageComponent(assistantMsg([], "toolUse"), true, undefined, undefined, 2);
    chat.addChild(th1);
    chat.addChild(streamingFail);
    const failedMsg = { ...assistantMsg([], "error"), errorMessage: "Network error" } as never;
    grouping.endAssistant(streamingFail, failedMsg);
    assert.equal(chat.children.includes(streamingFail), true, "failed streaming component ejected back to top level");
    assert.equal(chat.children.includes(th1), true, "remaining single thought unwrapped at top level");

    // 3. /visor open | close | toggle | errors controls both RunGroup and ThoughtGroup.
    grouping.boundary();
    const thA = new Pi.AssistantMessageComponent(assistantMsg([thoughtBlock("a")]), true, undefined, undefined, 2);
    const thB = new Pi.AssistantMessageComponent(assistantMsg([thoughtBlock("b")]), true, undefined, undefined, 2);
    chat.addChild(thA);
    chat.addChild(thB);
    const tg = chat.children.find((c): c is ThoughtGroup => c instanceof ThoughtGroup)!;
    assert.ok(tg);
    assert.equal(tg.expanded, false, "ThoughtGroup starts collapsed");

    // toggle targets latest visible group (ThoughtGroup is after RunGroup)
    assert.equal(grouping.controlGroups("toggle"), 1);
    assert.equal(tg.expanded, true, "/visor toggle opens latest ThoughtGroup");

    // close collapses both RunGroup and ThoughtGroup
    assert.equal(grouping.controlGroups("close"), 2);
    assert.equal(grouping.frames[0].group.expanded, false);
    assert.equal(tg.expanded, false);

    // open expands both RunGroup and ThoughtGroup
    assert.equal(grouping.controlGroups("open"), 2);
    assert.equal(grouping.frames[0].group.expanded, true);
    assert.equal(tg.expanded, true);

    // errors collapses ThoughtGroup as well as error-free RunGroup
    assert.equal(grouping.controlGroups("errors"), 2);
    assert.equal(grouping.frames[0].group.expanded, false);
    assert.equal(tg.expanded, false);
  } finally {
    grouping.dispose();
  }
});
