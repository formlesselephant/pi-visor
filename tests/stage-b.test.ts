import assert from "node:assert/strict";
import { before, test } from "node:test";
import * as Pi from "@earendil-works/pi-coding-agent";
import { Container, stripTerminalSequences } from "@earendil-works/pi-tui";
import { RunGroup } from "../src/run-group.js";
import { RunGrouping, TranscriptGrouping, groupingForMode } from "../src/run-integration.js";
import type { RunTheme } from "../src/run-style.js";
import { ThinkingManager } from "../src/thinking.js";
import { TurnBar } from "../src/turn-bar.js";
import { patchToolExecutionComponent } from "../src/tool-display.js";

const themeModule = await import(new URL("./modes/interactive/theme/theme.js", import.meta.resolve("@earendil-works/pi-coding-agent")).href);
Pi.initTheme("dark");
const base = themeModule.theme as RunTheme;
/** The Run theme is an explicit fg/bg/bold surface, exactly as production passes it. */
const runTheme = (): RunTheme => ({ fg: base.fg.bind(base), bg: base.bg.bind(base), bold: base.bold.bind(base) });
before(() => { assert.ok(patchToolExecutionComponent()); });
const plain = (component: { render(width: number): readonly string[] }, width = 100) =>
  component.render(width).map(stripTerminalSequences).join("\n");

/** Minimal live host: the real transcript seams, a fake renderer, no provider and no real session. */
function host() {
  const chat = new Container();
  const theme = runTheme();
  const mode: any = {
    chatContainer: chat, pendingTools: new Map(), outputPad: 1, ui: { theme, requestRender() {} },
    async handleEvent(event: any) {
      const message = event.message;
      if (event.type === "message_start" && message.role === "assistant") {
        this.streamingComponent = new Pi.AssistantMessageComponent(undefined, false, undefined, undefined, 1);
        chat.addChild(this.streamingComponent);
        this.streamingComponent.updateContent(message, true);
      } else if (event.type === "message_start" && message.role === "user") {
        chat.addChild(new Pi.UserMessageComponent("synthetic user", undefined, 1));
      } else if (event.type === "message_update" && this.streamingComponent) {
        this.streamingComponent.updateContent(message, true);
      } else if (event.type === "tool_execution_start") {
        this.pendingTools.get(event.toolCallId)?.markExecutionStarted();
      } else if (event.type === "tool_execution_end") {
        this.pendingTools.get(event.toolCallId)?.updateResult(event.result, false);
      } else if (event.type === "message_end" && message.role === "assistant" && this.streamingComponent) {
        this.streamingComponent.updateContent(message, false);
        for (const block of message.content ?? []) if (block.type === "toolCall") {
          const tool = new Pi.ToolExecutionComponent(block.name, block.id, block.arguments ?? {}, {}, undefined, this.ui, process.cwd());
          this.pendingTools.set(block.id, tool);
          chat.addChild(tool);
        }
        this.streamingComponent = undefined;
      }
    },
    addMessageToChat() {},
    renderSessionItems(items: any[]) {
      chat.clear();
      for (const item of items) {
        if (item.role === "user") chat.addChild(new Pi.UserMessageComponent(item.content ?? "user", undefined, 1));
        else if (item.role === "assistant") chat.addChild(new Pi.AssistantMessageComponent(item, false, undefined, undefined, 1));
      }
    },
    addCustomEntryToChat() {}, showStatus() {},
  };
  const grouping = new RunGrouping();
  grouping.capture(mode, { theme: theme, notify() {} });
  const controller = groupingForMode(mode) as TranscriptGrouping;
  const assistant = (text: string, stopReason = "stop", timestamp = 1000) => ({ role: "assistant", timestamp, stopReason, content: [{ type: "text", text }] });
  const toolTurn = (id: string, text?: string, timestamp = 1000) => ({
    role: "assistant", timestamp, stopReason: "toolUse",
    content: [...(text ? [{ type: "text", text }] : []), { type: "toolCall", id, name: "bash", arguments: {} }],
  });
  return {
    chat, mode, controller, grouping, assistant, toolTurn,
    user: () => mode.handleEvent({ type: "message_start", message: { role: "user", timestamp: 500, content: "synthetic" } }),
    start: () => mode.handleEvent({ type: "agent_start" }),
    send: (message: any) => mode.handleEvent({ type: "message_start", message }),
    end: (message: any) => mode.handleEvent({ type: "message_end", message }),
    settle: () => mode.handleEvent({ type: "agent_settled" }),
    names: () => chat.children.map((child) => child.constructor.name),
    text: () => plain(chat),
    group: (index = 0) => controller.frames[index].group,
  };
}

test("B2: Commentary → tool → Commentary → tool → final answer → settled groups only the commentary", async () => {
  const h = host();
  try {
    await h.start(); await h.user();
    const note1 = h.assistant("First plan"); await h.send(note1); await h.end(note1);
    const call1 = h.toolTurn("t1"); await h.send(call1); await h.end(call1);
    const note2 = h.assistant("Second plan"); await h.send(note2); await h.end(note2);
    const call2 = h.toolTurn("t2"); await h.send(call2); await h.end(call2);
    const final = h.assistant("The real answer"); await h.send(final); await h.end(final);

    assert.equal(h.controller.frames.length, 1, "one Run for the whole user turn");
    const group = h.group();
    assert.equal(group.counts.tools, 2);
    assert.equal(group.counts.notes, 2, "both intermediate explanations became Commentary inside the Run");
    const texts = group.children.map((child) => (child as { lastMessage?: { content: Array<{ text?: string }> } }).lastMessage?.content?.[0]?.text ?? child.constructor.name);
    assert.deepEqual(texts.filter((value) => value === "First plan" || value === "Second plan").length, 2);
    assert.ok(!texts.includes("The real answer"), "the final answer is never inside the Run");
    assert.match(h.text(), /The real answer/, "the final answer stays visible");

    assert.equal(group.expanded, false, "final body closes the parent while the Run is live");
    await h.settle();
    assert.equal(group.expanded, false, "settlement preserves the body collapse");
    assert.doesNotMatch(plain(group), /First plan|Second plan/, "collapsing the Run hides its Commentary");
    assert.match(h.text(), /The real answer/, "collapsing the Run never hides the final answer");
  } finally { h.grouping.dispose(); }
});

test("B2: undetermined text stays visible until a real tool confirms it, then rejoins in place", async () => {
  const h = host();
  try {
    await h.start(); await h.user();
    const pending = h.assistant("Maybe final?"); await h.send(pending);
    assert.match(h.text(), /Maybe final\?/, "text with no tool yet stays visible, outside any Run");
    assert.equal(h.controller.frames.length, 0);
    await h.end(pending);
    assert.equal(h.controller.frames.length, 0, "pure text never creates an empty Run");
    assert.match(h.text(), /Maybe final\?/);

    const call = h.toolTurn("t1"); await h.send(call); await h.end(call);
    assert.equal(h.controller.frames.length, 1, "the real tool opens the Run");
    assert.equal(h.group().counts.notes, 1, "the earlier text is reclassified as Commentary in place");
    const planOutside = h.chat.children.filter((child) => child.constructor.name === "AssistantMessageComponent");
    assert.equal(planOutside.length, 0, "it moved out of the flat transcript instead of being duplicated");
    assert.ok(h.group().children.some((child) => (child as { lastMessage?: { content: Array<{ text?: string }> } }).lastMessage?.content?.[0]?.text === "Maybe final?"),
      "it now lives inside the Run as Commentary");
    const final = h.assistant("Actual answer"); await h.send(final); await h.end(final);
    await h.settle();
    assert.match(h.text(), /Actual answer/);
    assert.doesNotMatch(plain(h.group()), /Maybe final\?/);
  } finally { h.grouping.dispose(); }
});

test("B2: a message mixing text and toolCall is never split or swallowed; all of its text stays readable", async () => {
  const h = host();
  try {
    await h.start(); await h.user();
    const mixed = { role: "assistant", timestamp: 1000, stopReason: "toolUse", content: [
      { type: "text", text: "Before the tool" }, { type: "toolCall", id: "t1", name: "bash", arguments: {} }, { type: "text", text: "Text after the tool" },
    ] };
    await h.send(mixed); await h.end(mixed);
    const group = h.group();
    assert.equal(group.counts.tools, 1, "the tool still joins the Run");
    assert.equal(group.counts.notes, 0, "no unreliable content-level split invented a Commentary");
    const outside = h.chat.children.filter((child) => child.constructor.name === "AssistantMessageComponent");
    assert.equal(outside.length, 1, "the mixed native component stays outside the Run");
    assert.match(h.text(), /Text after the tool/, "possible answer text is never hidden");
    assert.match(h.text(), /Before the tool/, "no text block is lost or duplicated");
    const final = h.assistant("Separate final"); await h.send(final); await h.end(final);
    await h.settle();
    assert.match(h.text(), /Separate final/);
    assert.match(h.text(), /Text after the tool/, "settling does not hide the mixed text either");
  } finally { h.grouping.dispose(); }
});

test("B2 Pi: explicit parent close survives thinking and new tools without blocking Commentary", async () => {
  const h = host();
  try {
    await h.start(); await h.user();
    const note = h.assistant("Plan"); await h.send(note); await h.end(note);
    const call1 = h.toolTurn("t1"); await h.send(call1); await h.end(call1);
    const group = h.group();
    assert.equal(group.expanded, true);
    assert.equal(h.grouping.control("close"), 1);
    assert.equal(group.expanded, false);
    const thinking = { role: "assistant", content: [{ type: "thinking", thinking: "Synthetic next interval" }] };
    await h.send(thinking);
    await h.mode.handleEvent({ type: "message_update", message: thinking, assistantMessageEvent: { type: "thinking_delta", contentIndex: 0 } });
    assert.equal(group.expanded, false, "thinking does not unlock the parent");
    await h.end(thinking);
    const later = h.assistant("More plan"); await h.send(later); await h.end(later);
    const call2 = h.toolTurn("t2"); await h.send(call2); await h.end(call2);
    assert.equal(group.expanded, false, "the new tool respects explicit close");
    assert.equal(group.counts.tools, 2);
    assert.equal(group.counts.notes, 2);
    assert.equal(h.grouping.control("toggle"), 1);
    assert.equal(group.expanded, true);
    assert.equal((h.text().match(/Commentary More plan/g) ?? []).length, 1);
    const final = h.assistant("Final synthetic answer"); await h.send(final);
    assert.equal(group.expanded, false);
    h.grouping.control("open");
    final.content[0].text += " extended";
    await h.mode.handleEvent({ type: "message_update", message: final, assistantMessageEvent: { type: "text_delta", contentIndex: 0 } });
    await h.end(final); await h.settle();
    assert.equal(group.expanded, true, "the rest of the open segment and settlement preserve manual open");
    h.grouping.control("close");
    await h.user(); await h.start();
    const next = h.toolTurn("next-turn"); await h.send(next); await h.end(next);
    assert.notEqual(h.group(1), group);
    assert.equal(h.group(1).expanded, true, "the new Run does not inherit explicit close");
    assert.equal(group.expanded, false);
  } finally { h.grouping.dispose(); }
});

test("B2: reload/rebuild renders history once, without duplicated Commentary or lost text", async () => {
  const h = host();
  try {
    await h.start(); await h.user();
    const note = h.assistant("Historic plan"); await h.send(note); await h.end(note);
    const call = h.toolTurn("t1"); await h.send(call); await h.end(call);
    const final = h.assistant("Historic answer"); await h.send(final); await h.end(final);
    await h.settle();
    const history = [
      { role: "user", timestamp: 500, content: "synthetic" },
      h.assistant("Historic plan"),
      h.toolTurn("t1"),
      { role: "toolResult", timestamp: 1100, toolCallId: "t1", content: [{ type: "text", text: "ok" }] },
      h.assistant("Historic answer", "stop", 1200),
    ];
    h.mode.renderSessionItems(history);
    h.mode.renderSessionItems(history);
    const text = h.text();
    assert.equal((text.match(/Historic plan/g) ?? []).length, 1, "rebuild shows the Commentary exactly once");
    assert.equal((text.match(/Historic answer/g) ?? []).length, 1, "rebuild shows the final answer exactly once");
    assert.equal(h.controller.frames.length, 1, "rebuild builds one Run, not a duplicate");
  } finally { h.grouping.dispose(); }
});

test("B2 Pi: each visible body segment folds once, even with pending or failed tools; settlement preserves the current layer", async () => {
  const h = host();
  const delta = (message: object, contentIndex: number) => h.mode.handleEvent({ type: "message_update", message, assistantMessageEvent: { type: "text_delta", contentIndex } });
  try {
    await h.start(); await h.user();
    const firstCall = h.toolTurn("pending-before-body"); await h.send(firstCall); await h.end(firstCall);
    const group = h.group();
    group.setExpanded(true); // Ctrl+O choice must survive automatic parent changes.
    const firstTool = group.entries.find((child) => child.kind === "tool")!;
    const first = h.assistant(""); await h.send(first);
    first.content[0].text = "First body";
    await delta(first, 0);
    assert.equal(group.expanded, false);
    assert.equal(h.controller.current!.paused, false, "pending tool prevents pause, not fold");
    assert.equal((firstTool.component as unknown as { expanded: boolean }).expanded, true);
    await h.mode.handleEvent({ type: "tool_execution_end", toolCallId: "pending-before-body", result: { content: [{ type: "text", text: "boom" }], isError: true } });
    assert.equal(group.expanded, false, "late result does not reopen");
    assert.match(h.text(), /1 error/);
    assert.match(h.text(), /First body/);
    group.setLayerExpanded(true);
    first.content[0].text = "First body extended";
    await delta(first, 0);
    assert.equal(group.expanded, true, "later delta does not override a manual open");
    first.content.push({ type: "text", text: "Second visible segment" });
    await delta(first, 1);
    assert.equal(group.expanded, false, "next block overrides manual open even with a failed tool");
    await h.end(first);
    const next = h.toolTurn("actual-next"); await h.send(next); await h.end(next);
    assert.equal(h.group(), group);
    assert.equal(group.expanded, true);
    const newTool = group.entries.filter((child) => child.kind === "tool").at(-1)!;
    assert.equal((newTool.component as unknown as { expanded: boolean }).expanded, true, "new tools inherit Ctrl+O, not the automatic parent layer");
    const count = group.counts.notes;
    assert.equal((h.text().match(/Commentary First body extended/g) ?? []).length, 1);
    group.setLayerExpanded(false);
    await h.send(next); await h.end(next); // replay of the existing tool call ID
    assert.equal(group.expanded, false);
    assert.equal(group.counts.notes, count);
    assert.equal(group.counts.tools, 2);
    group.setLayerExpanded(true);
    await h.settle();
    assert.equal(group.expanded, true);
  } finally { h.grouping.dispose(); }
});

test("B2 Pi: text appended to an already grouped tool message stays readable outside the collapsed Run", async () => {
  const h = host();
  try {
    await h.start(); await h.user();
    const mixed = h.toolTurn("stream-mixed");
    await h.send(mixed);
    const component = h.mode.streamingComponent;
    h.chat.addChild(new Pi.ToolExecutionComponent("bash", "stream-mixed", {}, {}, undefined, h.mode.ui, process.cwd()));
    assert.ok(h.group().children.includes(component));
    const previous = mixed.content;
    const message = { ...mixed, content: [...previous, { type: "text", text: "Keep the mixed body visible" }] };
    await h.mode.handleEvent({ type: "message_update", message, assistantMessageEvent: { type: "text_delta", contentIndex: 1 } });
    assert.equal(h.group().expanded, false);
    assert.equal(h.controller.current!.paused, false);
    assert.ok(h.chat.children.includes(component));
    assert.ok(!h.group().children.includes(component));
    assert.equal(message.content.length, 2);
    assert.equal(message.content[0], previous[0]);
    await h.end(message);
    assert.equal(h.group().counts.tools, 1);
    assert.equal((h.text().match(/Keep the mixed body visible/g) ?? []).length, 1);
  } finally { h.grouping.dispose(); }
});

test("B2 pause: body after tools pauses the Run clock and collapses it while Working keeps growing", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now: 1_700_000_000_000 });
  const h = host();
  let label = "";
  const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
  const bar = new TurnBar(new ThinkingManager());
  bar.install({ on: (name: string, handler: never) => handlers.set(name, handler as never) } as never);
  const barCtx = { sessionManager: { getBranch: () => [] }, ui: { theme: runTheme(), setWorkingMessage: (value?: string) => { label = value ?? ""; } } };
  const working = () => label;
  const runLine = () => stripTerminalSequences(h.chat.render(100).find((line) => line.includes("Run 1")) ?? "");
  const runDuration = () => stripTerminalSequences(h.chat.render(100).join("\n"));
  try {
    handlers.get("agent_start")!({}, barCtx);
    await h.mode.handleEvent({ type: "agent_start" });
    await h.mode.handleEvent({ type: "message_start", message: { role: "user", timestamp: Date.now(), content: "synthetic" } });
    const stream = { role: "assistant", content: [] };
    handlers.get("message_start")!({ message: stream }, barCtx);
    handlers.get("message_update")!({ message: { ...stream }, assistantMessageEvent: { type: "text_delta", delta: "go" } }, barCtx);
    assert.match(working(), /Working · 0s/, "Working starts its own clock at first response");

    const call = h.toolTurn("t1");
    await h.mode.handleEvent({ type: "message_start", message: call });
    await h.mode.handleEvent({ type: "message_end", message: call });
    await h.mode.handleEvent({ type: "tool_execution_start", toolCallId: "t1", toolName: "bash" });
    t.mock.timers.tick(6000);
    assert.match(runDuration(), /running · 6s/, "the existing tool summary advances without any tool delta");
    await h.mode.handleEvent({ type: "tool_execution_end", toolCallId: "t1", result: { content: [{ type: "text", text: "ok" }], isError: false } });
    assert.match(runDuration(), /6s/, "the Run counts its executing phase");
    assert.match(runLine(), /● Run 1 · Working/, "a live Run shows its solid light");

    // Body text after the tool: the Run freezes and collapses; Working keeps running.
    const body = h.assistant("The answer began");
    await h.mode.handleEvent({ type: "message_start", message: body });
    await h.mode.handleEvent({ type: "message_update", message: body, assistantMessageEvent: { type: "text_delta", delta: "The answer began" } });
    assert.equal(h.controller.frames[0].paused, true, "the Run clock pauses on body text");
    assert.equal(h.group().expanded, false, "a clean untouched Run collapses when the answer starts");
    const frozen = runDuration();
    t.mock.timers.tick(9000);
    assert.equal(runDuration(), frozen, "the paused Run duration never advances");
    assert.match(runDuration(), /6s/, "it keeps the frozen value");
    assert.match(working(), /Working · 15s/, "Working keeps counting to the end of the turn");

    // The answer message finishes (still no tool); the Run stays paused.
    await h.mode.handleEvent({ type: "message_end", message: body });
    assert.equal(h.controller.frames[0].paused, true, "ending a body-only message does not resume the clock");

    // A new real tool resumes the same Run from the frozen value and re-expands it.
    const call2 = h.toolTurn("t2");
    await h.mode.handleEvent({ type: "message_start", message: call2 });
    await h.mode.handleEvent({ type: "message_end", message: call2 });
    assert.equal(h.controller.frames[0].paused, false, "a new real tool resumes the Run clock");
    assert.equal(h.group().expanded, true, "the resumed Run re-expands for reading");
    t.mock.timers.tick(2000);
    assert.match(runDuration(), /8s/, "resume continues from the frozen 6s and excludes the 9s text interval");
    assert.match(working(), /Working · 17s/, "Working is unaffected by the Run pause/resume");
    assert.equal(h.group().counts.notes, 1, "the paused body text was regrouped as Commentary in the Run");
  } finally { bar.dispose(); h.grouping.dispose(); }
});
