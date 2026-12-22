import assert from "node:assert/strict";
import test from "node:test";
import * as Pi from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, Text } from "@earendil-works/pi-tui";
import { RunGroup } from "../src/run-group.js";
import { ThinkingManager, type ThoughtLine } from "../src/thinking.js";

Pi.initTheme("dark");
const themeModule = await import(new URL("./modes/interactive/theme/theme.js", import.meta.resolve("@earendil-works/pi-coding-agent")).href);
const WIDTH = 100;
const display = (component: { render(width: number): string[] }) => component.render(WIDTH).map((row) => stripTerminalSequences(row).trimEnd());
const text = (value: string) => ({ type: "text", text: value });
const thought = (thinking = "") => ({ type: "thinking", thinking });
const toolCall = { type: "toolCall", id: "layout-synth", name: "bash", arguments: { command: "synthetic not executed" } };
const assistant = (content: unknown[], stopReason = "stop", errorMessage?: string) => ({ role: "assistant", content, stopReason, errorMessage });
const owner = (message?: ReturnType<typeof assistant>) => new Pi.AssistantMessageComponent(message as never);
const children = (component: Pi.AssistantMessageComponent) => (component as unknown as { contentContainer: { children: Array<Partial<ThoughtLine>> } }).contentContainer.children;

for (const afterProse of [false, true]) test(`chat Thought layout: ${afterProse ? "after existing prose" : "first block"}, same position from empty start to frozen`, (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_700_000_001_000 });
  const manager = new ThinkingManager(); assert.ok(manager.installPatch());
  try {
    const before = afterProse ? [text("Before paragraph.\n\nSecond paragraph.")] : [];
    const block = thought();
    const message = assistant([...before, block]);
    const c = owner(); manager.beginMessage(message);
    const container = (c as unknown as { contentContainer: { children: object[]; addChild(child: object): void } }).contentContainer;
    const add = container.addChild;
    let nativeTop: object | undefined;
    container.addChild = function (child) {
      if (this.children.length === 0 && child.constructor.name === "Spacer") nativeTop = child;
      add.call(this, child);
    };
    const update = () => {
      nativeTop = undefined;
      c.updateContent(message as never, true);
      if (nativeTop) assert.equal(container.children[0], nativeTop, "reuse the native top spacer when present");
    };
    update();
    const index = before.length;
    manager.trackMessageUpdate("thinking_start", undefined, message, index); update();
    const empty = display(c);
    t.mock.timers.tick(1000);
    block.thinking = "One.\n\nTwo.";
    manager.trackMessageUpdate("thinking_delta", block.thinking, message, index); update();
    const delta = display(c);
    t.mock.timers.tick(1000);
    manager.trackMessageUpdate("thinking_end", undefined, message, index); update();
    const frozen = display(c);
    message.content.push(text("After paragraph.\n\nAnother paragraph.")); update();
    const collapsed = display(c);
    c.invalidate(); assert.deepEqual(display(c), collapsed);
    const line = children(c).find((child) => child.__visorThoughtLine)!;
    line.setExpanded!(true);
    const expanded = display(c);
    c.invalidate(); assert.deepEqual(display(c), expanded);
    children(c).find((child) => child.__visorThoughtLine)!.setExpanded!(false);
    assert.deepEqual(display(c), collapsed);
    t.diagnostic(JSON.stringify({ empty, delta, frozen, collapsed, expanded }));
    const lead = afterProse ? ["", " Before paragraph.", "", " Second paragraph.", ""] : [""];
    const tail = ["", " After paragraph.", "", " Another paragraph."];
    assert.deepEqual(empty, [...lead, " ● Thinking · 0s"]);
    assert.deepEqual(delta, [...lead, " ● Thinking · 1s · ~3 out"]);
    assert.deepEqual(frozen, [...lead, " ● Thought · 2s · ~3 out"]);
    assert.deepEqual(collapsed, [...frozen, ...tail]);
    assert.deepEqual(expanded, [...frozen, "   One.", "", "   Two.", ...tail]);
  } finally { manager.uninstallPatch(); }
});

test("chat Thought anchor: an earlier empty block never displaces a later confirmed first frame", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_700_000_001_000 });
  const manager = new ThinkingManager(); assert.ok(manager.installPatch());
  try {
    const active = thought();
    const message = assistant([thought(), text("Body A."), active]);
    const c = owner(); manager.beginMessage(message);
    const update = (streaming = true) => { c.updateContent({ ...message } as never, streaming); return display(c); };
    const before = update();
    manager.trackMessageUpdate("thinking_start", undefined, message, 2);
    const empty = update();
    t.mock.timers.tick(1_000); active.thinking = "plan";
    manager.trackMessageUpdate("thinking_delta", active.thinking, message, 2);
    const delta = update();
    t.mock.timers.tick(1_000); message.content.push(text("Body B."));
    manager.trackMessageUpdate("text_start", undefined, message, 3);
    const body = update();
    message.content.push(thought()); manager.trackMessageUpdate("thinking_start", undefined, message, 4);
    const nextInterval = update();
    t.mock.timers.tick(1_000); manager.finalizeMessage(message);
    const settled = update(false); c.invalidate(); assert.deepEqual(display(c), settled);
    t.diagnostic(JSON.stringify({ before, empty, delta, body, nextInterval, settled }));
    const lead = ["", " Body A.", ""];
    assert.deepEqual(before, ["", " Body A."]);
    assert.deepEqual(empty, [...lead, " ● Thinking · 0s"]);
    assert.deepEqual(delta, [...lead, " ● Thinking · 1s · ~1 out"]);
    assert.deepEqual(body, [...lead, " ● Thought · 2s · ~1 out", "", " Body B."]);
    assert.deepEqual(nextInterval, [...lead, " ● Thinking · 2s · ~1 out", "", " Body B."]);
    assert.deepEqual(settled, [...lead, " ● Thought · 3s · ~1 out", "", " Body B."]);
  } finally { manager.uninstallPatch(); }
});

test("chat Thought anchor: an already displayed empty first frame survives later intervals on the same owner", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_700_000_001_000 });
  const manager = new ThinkingManager(); assert.ok(manager.installPatch());
  try {
    const message = assistant([thought()]);
    const c = owner(); manager.beginMessage(message);
    const update = (streaming = true) => { c.updateContent({ ...message } as never, streaming); return display(c); };
    manager.trackMessageUpdate("thinking_start", undefined, message, 0);
    assert.deepEqual(update(), ["", " ● Thinking · 0s"]);
    t.mock.timers.tick(1_000);
    message.content.push(text("Body A."), thought());
    manager.trackMessageUpdate("text_start", undefined, message, 1);
    assert.deepEqual(update(), ["", " ● Thought · 1s", "", " Body A."]);
    manager.trackMessageUpdate("thinking_start", undefined, message, 2);
    assert.deepEqual(update(), ["", " ● Thinking · 1s", "", " Body A."]);
    message.content[2] = thought("plan");
    manager.trackMessageUpdate("thinking_delta", "plan", message, 2);
    assert.deepEqual(update(), ["", " ● Thinking · 1s · ~1 out", "", " Body A."]);
    t.mock.timers.tick(1_000); manager.finalizeMessage(message);
    const expected = ["", " ● Thought · 2s · ~1 out", "", " Body A."];
    assert.deepEqual(update(false), expected);
    c.invalidate(); assert.deepEqual(display(c), expected);
    assert.deepEqual(display(owner(structuredClone(message))), ["", " Body A.", "", " ● Thought · ~1 out"], "a separate history owner never inherits that placeholder");
  } finally { manager.uninstallPatch(); }
});

test("chat Thought anchor: historical rebuild uses the first actual thought, not an earlier empty block", (t) => {
  const manager = new ThinkingManager(); assert.ok(manager.installPatch());
  try {
    const message = assistant([thought(), text("Body A."), thought("plan"), text("Body B.")]);
    const c = owner(message);
    const rendered = display(c);
    t.diagnostic(JSON.stringify(rendered));
    const expected = ["", " Body A.", "", " ● Thought · ~1 out", "", " Body B."];
    assert.deepEqual(rendered, expected);
    c.setHiddenThinkingLabel("");
    assert.deepEqual(display(c), expected, "hiding the native label does not move the actual thought position");
  } finally { manager.uninstallPatch(); }
});

for (const stopped of ["stop", "error", "aborted"]) test(`chat Thought layout: merged slots remove only thought separators (${stopped})`, (t) => {
  const manager = new ThinkingManager(); assert.ok(manager.installPatch());
  try {
    const message = assistant([thought("one!"), text("Body A."), thought("two!"), text("Body B.\n\nBody paragraph."), thought("end!")], stopped, "synthetic terminal");
    const original = structuredClone(message);
    const c = owner(message);
    const snapshot = display(c);
    t.diagnostic(JSON.stringify(snapshot));
    assert.deepEqual(message, original);
    assert.equal(children(c).filter((child) => child.__visorThoughtLine).length, 1);
    const terminal = stopped === "stop" ? [] : ["", stopped === "error" ? " Error: synthetic terminal" : " synthetic terminal"];
    assert.deepEqual(snapshot, ["", " ● Thought · ~3 out", "", " Body A.", " Body B.", "", " Body paragraph.", ...terminal]);
  } finally { manager.uninstallPatch(); }
});

test("Run Thought/Commentary layout: same assistant content retains stage-one frame rows", (t) => {
  const manager = new ThinkingManager(); assert.ok(manager.installPatch());
  try {
    const message = assistant([text("Before paragraph.\n\nSecond paragraph."), thought("One.\n\nTwo."), text("After paragraph.\n\nAnother paragraph."), toolCall], "toolUse");
    const c = owner(message);
    const group = new RunGroup({ index: 1, live: true, durationMs: 7_000 }, () => themeModule.theme, true);
    const note = group.addCommentary(c);
    const tool = new Pi.ToolExecutionComponent("bash", toolCall.id, toolCall.arguments, {}, undefined, { requestRender() {} } as never, process.cwd());
    tool.setArgsComplete(); tool.updateResult({ isError: false, content: [{ type: "text", text: "synthetic output" }] });
    group.addTool(tool);
    note.setGroupExpanded(true); children(c).find((child) => child.__visorThoughtLine)!.setExpanded!(true);
    const expanded = display(group);
    group.setExpanded(false);
    const collapsed = display(group);
    t.diagnostic(JSON.stringify({ expanded, collapsed }));
    // Captured before changing the layout from the same Pi components and content (including every guide-only row).
    assert.deepEqual(expanded, ["▾ ● Run 1 · Working", "│ 7s · 1 tool", "│ ● Commentary Before paragraph.", "│   4 lines",
      "│   ● Thought · ~3 out", "│     One.", "│", "│     Two.", "│   Before paragraph.", "│", "│   Second paragraph.",
      "│   After paragraph.", "│", "│   Another paragraph.", "│", "│", "│  bash", "│", "│  {",
      '│    "command": "synthetic not executed"', "│  }", "│  synthetic output", "│", "▴ Collapse · Run 1"]);
    assert.deepEqual(collapsed, ["▸ ● Run 1 · Working", "  7s · 1 tool"]);
    assert.equal(group.model.durationMs, 7_000);
  } finally { manager.uninstallPatch(); }
});

test("unrecognized chat child layout keeps original native rows", () => {
  const manager = new ThinkingManager(); assert.ok(manager.installPatch());
  try {
    const c = owner();
    const container = (c as unknown as { contentContainer: { addChild(child: object): void } }).contentContainer;
    const add = container.addChild;
    const prefix = new Text("Unknown layout", 0, 0);
    let insert = true;
    container.addChild = function (child) {
      if (insert) { insert = false; add.call(this, prefix); }
      add.call(this, child);
    };
    c.updateContent(assistant([thought("Visible thought"), text("Body")]) as never, false);
    assert.deepEqual(display(c), ["Unknown layout", "", " Thinking...", "", " Body"]);
  } finally { manager.uninstallPatch(); }
});
