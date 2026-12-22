import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { before, test } from "node:test";
import * as Pi from "@earendil-works/pi-coding-agent";
import { Container, Text, Spacer, stripTerminalSequences, visibleWidth, type Component } from "@earendil-works/pi-tui";
import { RunGroup } from "../src/run-group.js";
import { RunGrouping, TranscriptGrouping, groupingForMode, type TranscriptMessage } from "../src/run-integration.js";
import { patchToolExecutionComponent } from "../src/tool-display.js";
import { formatDurShort, formatTime } from "../src/format.js";
import { ThinkingManager } from "../src/thinking.js";
import { CommentaryRunChild } from "../src/run-child.js";
import { TurnFooterStore, type FooterEntry } from "../src/turn-footer.js";

const themeModule = await import(new URL("./modes/interactive/theme/theme.js", import.meta.resolve("@earendil-works/pi-coding-agent")).href);
Pi.initTheme("dark");
const theme = () => themeModule.theme;
before(() => { assert.ok(patchToolExecutionComponent()); assert.ok(new ThinkingManager().installPatch()); });
const directory = new URL("./fixtures/native-order/", import.meta.url);
const trace = async (name: string): Promise<any[]> => (await readFile(new URL(name, directory), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
const natural = await trace("natural.jsonl");
const seeded = await trace("seeded-cleanup.jsonl");
const plain = (group: RunGroup, width = 120) => group.render(width).map(stripTerminalSequences).join("\n");
const nativeUi = { requestRender() {} } as never;

/** The input is captured native calls. Only the transcript storage is fake. */
function replay(rows: any[], onCheckpoint?: (record: any, state: any) => void) {
  let clock = rows[0].time;
  const chat = new Container();
  const notices: string[] = [];
  const controller = new TranscriptGrouping(chat, theme, (message) => notices.push(message), () => clock);
  assert.ok(controller.install());
  const components = new Map<string, Component>();
  const ids = new WeakMap<object, string>();
  const toolIds = new Map<string, Component>();
  const messageStack: Array<TranscriptMessage | undefined> = [];
  const endings = new Map<string, Component | undefined>();
  const leafIds = () => chat.children.flatMap((child) => child instanceof RunGroup ? child.children : [child]).map((child) => ids.get(child));
  for (const row of rows) {
    clock = row.time;
    if (row.op === "component") {
      let component: Component;
      if (row.kind === "AssistantMessageComponent") component = new Pi.AssistantMessageComponent(undefined);
      else if (row.kind === "ToolExecutionComponent") {
        component = new Pi.ToolExecutionComponent(row.toolName, row.toolCallId, row.args, {}, undefined, nativeUi, process.cwd());
        toolIds.set(row.toolCallId, component);
      } else if (row.kind === "UserMessageComponent") component = new Pi.UserMessageComponent((row.text ?? "user fixture").trim());
      else if (row.kind === "Spacer") component = new Spacer(1);
      else component = new Text(row.text ?? "fixture row", 0, 0);
      components.set(row.id, component); ids.set(component, row.id);
    } else if (row.op === "component_call") {
      const component = components.get(row.id) as any;
      const args = [...row.args];
      // JSON represents absent optional flags as null; native calls used undefined.
      if (["updateContent", "updateResult"].includes(row.method) && args[1] === null) args[1] = undefined;
      component[row.method](...args);
    } else if (row.op === "event" && row.phase === "before") {
      if (row.event.type === "agent_start") controller.begin();
      if (row.event.message) controller.beforeMessage(row.event.message);
      if (row.event.type === "message_end" && row.event.message?.role === "assistant") {
        endings.set(String(row.event.message.timestamp), components.get(row.streaming));
        if (row.event.message.stopReason === "aborted") controller.stopPending(row.pending.map((id: string) => toolIds.get(id)!).filter(Boolean));
      }
    } else if (row.op === "method" && row.phase === "before") {
      if (row.method === "addMessageToChat") {
        messageStack.push(controller.message);
        controller.beforeMessage(row.args[0]);
      }
      if (row.method === "renderSessionItems") { controller.rebuilding++; controller.prepareRebuild(row.args[0]); }
    } else if (row.op === "method" && row.phase === "after") {
      if (row.method === "addMessageToChat") controller.message = messageStack.pop();
      if (row.method === "renderSessionItems") controller.rebuilding--;
      if (row.method === "showStatus" && row.statusText) (components.get(row.statusText) as Text).setText(row.statusMessage);
    } else if (row.op === "addChild") chat.addChild(components.get(row.id)!);
    else if (row.op === "removeChild") chat.removeChild(components.get(row.id)!);
    else if (row.op === "clear") chat.clear();
    else if (row.op === "splice") {
      if (row.count) {
        // Container.removeChild itself invokes Array.splice. The parent operation
        // already removed it through the group-aware seam; do not remove twice.
        for (const id of row.before.slice(row.index, row.index + row.count)) {
          if (leafIds().includes(id)) chat.removeChild(components.get(id)!);
        }
      }
      if (row.ids.length) controller.spliceBefore(components.get(row.before[row.index]), row.ids.map((id: string) => components.get(id)!));
    } else if (row.op === "event" && row.phase === "after") {
      if (row.event.type === "message_end" && row.event.message?.role === "assistant") controller.endAssistant(endings.get(String(row.event.message.timestamp)), row.event.message);
      if (row.event.type === "agent_settled") controller.finish();
      // Grouping changes chrome, not the native logical operation order.
      assert.deepEqual(leafIds(), row.children, `logical order at recorded seq ${row.seq} (${row.scene}/${row.event.type})`);
      onCheckpoint?.(row, { controller, chat, components, ids, leafIds });
    }
  }
  return { chat, controller, components, notices, ids, leafIds };
}

test("fixture provenance is actual Pi 0.99.1 native order with all required natural scenarios", async () => {
  const provenance = JSON.parse(await readFile(new URL("natural-provenance.json", directory), "utf8"));
  const manifest = JSON.parse(await readFile(new URL("natural-paths.json", directory), "utf8"));
  assert.equal(provenance.piVersion, "0.99.1");
  assert.equal(provenance.groupingLoaded, false);
  assert.equal(provenance.seedEnabled, false);
  const recorder = await readFile(new URL("./fixtures/record-pi-order.js", import.meta.url));
  assert.equal(createHash("sha256").update(recorder).digest("hex"), provenance.recorderSha256);
  const bytes = await readFile(new URL("natural.jsonl", directory));
  assert.equal(createHash("sha256").update(bytes).digest("hex"), manifest.traceSha256);
  assert.ok(natural.length > 400);
  for (const scene of ["abort-text", "provider-error", "abort-toolstream"]) {
    assert.ok(natural.some((row) => row.scene === scene && row.op === "provider_pause"));
    assert.ok(natural.some((row) => row.scene === scene && row.op === "event" && row.phase === "after" && row.event.type === "agent_settled"));
    assert.equal(natural.filter((row) => row.scene === scene && row.op === "removeChild").length, 0);
  }
  assert.deepEqual(manifest.removeChildCounts, { "abort-text": 0, "provider-error": 0, "abort-toolstream": 0 });
  assert.ok(natural.some((row) => row.op === "splice"));
  assert.ok(natural.some((row) => row.op === "fixture_input"));
  assert.ok(natural.some((row) => row.op === "event" && row.event.message?.role === "user" && row.event.message.content?.some((block: any) => block.text === "steer-case")));
  assert.ok(natural.some((row) => row.op === "event" && row.event.message?.role === "user" && row.event.message.content?.some((block: any) => block.text === "followup-case")));
  assert.ok(natural.some((row) => row.op === "clear" && row.scene === "compaction"));
  assert.ok(natural.some((row) => row.op === "method" && row.method === "renderSessionItems" && row.scene === "compaction"));
  assert.ok(!natural.some((row) => row.op === "fixture_setup"));
});

test("replay preserves every recorded native leaf order, user boundary, final/no-tool placement and custom/status row", () => {
  let queueChecked = false, emptyChecked = false, rebuildChecked = false;
  const state = replay(natural, (row, state) => {
    if (row.event.type === "agent_settled" && row.scene === "queue") {
      queueChecked = true;
      assert.equal(state.controller.frames.length, 3, "steering and follow-up each close the current frame");
      assert.deepEqual(state.controller.frames.map((frame: any) => frame.group.counts.tools), [1, 1, 1]);
      assert.deepEqual(state.controller.frames.map((frame: any) => frame.group.counts.notes), [1, 1, 1]);
      assert.ok(state.controller.frames[0].group.entries.some((child: any) => child.kind === "row"));
      const final = state.chat.children.filter((child: Component) => child.constructor.name === "AssistantMessageComponent");
      assert.ok(final.length >= 1);
      assert.ok(final.every((child: any) => !child.hasToolCalls), "final text stays native outside the frames");
    }
    if (row.event.type === "agent_settled" && row.scene === "no-tool") {
      emptyChecked = true;
      assert.equal(state.controller.frames.length, 3, "no-tools adds no frame");
    }
    if (row.event.type === "compaction_end") {
      rebuildChecked = true;
      assert.equal(state.controller.frames.length, 1);
      const group = state.controller.frames[0].group;
      assert.equal(group.expanded, false);
      assert.ok(group.entries.every((child: any) => child.kind === "row" || !child.expanded));
      assert.match(plain(group), /Run 1 · Cancelled/);
      assert.doesNotMatch(plain(group), /error/, "zero errors are not shown");
    }
  });
  assert.ok(queueChecked && emptyChecked && rebuildChecked);
  assert.deepEqual(state.notices, []);
  state.controller.dispose();
});

test("seeded cleanup is marked fixture setup before a real native agent_end removeChild", async () => {
  const provenance = JSON.parse(await readFile(new URL("seeded-provenance.json", directory), "utf8"));
  assert.equal(provenance.seedEnabled, true);
  const setup = seeded.find((row) => row.op === "fixture_setup");
  assert.equal(setup.source, "FIXTURE SETUP");
  const removal = seeded.find((row) => row.op === "removeChild");
  assert.equal(removal.source, "native");
  assert.equal(removal.id, setup.id);
  assert.ok(removal.seq > setup.seq);
  const event = seeded.find((row) => row.op === "event" && row.phase === "before" && row.event.type === "agent_end");
  assert.ok(event.seq < setup.seq);
  const state = replay(seeded);
  assert.ok(!state.leafIds().includes(setup.id));
  assert.equal(state.controller.frames.length, 0);
  state.controller.dispose();
});

function assistant(timestamp?: number) {
  return new Pi.AssistantMessageComponent({ role: "assistant", timestamp, content: [{ type: "text", text: "Commentary" }, { type: "toolCall", id: "tool", name: "fixture_hold", arguments: {} }], stopReason: "toolUse" } as never);
}
function component(id = "tool") { return new Pi.ToolExecutionComponent("fixture_hold", id, {}, {}, undefined, nativeUi, process.cwd()); }

test("group-aware removeChild removes a streaming component inside the frame, not just flat siblings", () => {
  const chat = new Container();
  const controller = new TranscriptGrouping(chat, theme, () => {});
  assert.ok(controller.install()); controller.begin();
  const note = assistant(1000); chat.addChild(note);
  const tool = component(); chat.addChild(tool);
  assert.equal(controller.frames[0].group.counts.notes, 1);
  assert.ok(!chat.children.includes(note));
  chat.removeChild(note);
  assert.equal(controller.frames[0].group.counts.notes, 0);
  assert.equal(controller.frames[0].group.counts.tools, 1);
  assert.ok(!controller.frames[0].group.children.includes(note));
  controller.dispose();
});

test("provisional stream stays flat until its first tool; no-tools final never becomes a note", () => {
  const chat = new Container();
  const controller = new TranscriptGrouping(chat, theme, () => {});
  assert.ok(controller.install()); controller.begin();
  controller.beforeMessage({ role: "assistant", timestamp: 1000, content: [], stopReason: "pending" });
  const stream = new Pi.AssistantMessageComponent(undefined); chat.addChild(stream);
  assert.ok(chat.children.includes(stream)); assert.equal(controller.frames.length, 0);
  stream.updateContent({ role: "assistant", timestamp: 1000, content: [{ type: "text", text: "Direct final" }], stopReason: "stop" } as never, false);
  controller.endAssistant(stream, { role: "assistant", timestamp: 1000, content: [{ type: "text", text: "Direct final" }], stopReason: "stop" });
  assert.equal(controller.frames.length, 0); assert.ok(chat.children.includes(stream));
  controller.dispose();
});

test("runtime seam failure rolls back partial grouping without duplicate flat components", () => {
  const chat = new Container();
  const originalAdd = chat.addChild;
  const notices: string[] = [];
  const controller = new TranscriptGrouping(chat, theme, (message) => notices.push(message));
  assert.ok(controller.install()); controller.begin();
  const note = assistant(1000); chat.addChild(note);
  // Model a future Pi component with a working native renderer but no old Box field.
  const future = Object.create(Pi.ToolExecutionComponent.prototype);
  future.render = () => ["future native tool"]; future.invalidate = () => {};
  chat.addChild(future);
  assert.equal(controller.active, false);
  assert.deepEqual(chat.children, [note, future]);
  assert.equal(chat.addChild, originalAdd);
  assert.equal(notices.length, 1);
  assert.ok(!chat.children.some((child) => child instanceof RunGroup));
});

test("rebuilt E8 tool time uses result timestamp, duration is always omitted, and missing values omit separators", () => {
  for (const [start, end] of [[1000, 2250], [1000, undefined], [undefined, 2250]] as const) {
    const chat = new Container();
    const controller = new TranscriptGrouping(chat, theme, () => {});
    assert.ok(controller.install()); controller.rebuilding++;
    const message = { role: "assistant", timestamp: start, stopReason: "toolUse", content: [{ type: "toolCall", id: "tool" }] };
    const result = { role: "toolResult", timestamp: end, toolCallId: "tool", content: [{ type: "text", text: "body" }] };
    controller.prepareRebuild([message, result]);
    controller.beforeMessage(message);
    chat.addChild(assistant(start));
    const tool = component(); chat.addChild(tool);
    tool.updateResult({ content: [{ type: "text", text: "body" }], isError: false });
    controller.rebuilding--;
    const group = controller.frames[0].group;
    assert.equal(group.expanded, false);
    group.setLayerExpanded(true);
    const text = plain(group);
    // OLD: the Run header showed no clock. NEW (decision A): row 1 shows the Run's clock, right-aligned and dim.
    assert.equal(controller.frames[0].group.model.displayTime, start, "first observed member time is retained");
    assert.doesNotMatch(text.split("\n")[0], /\b\d\d:\d\d:\d\d\b/);
    assert.ok(text.includes("1 line"));
    const toolFooter = text.split("\n").find((line) => line.includes("1 line"))!;
    assert.ok(!/\d+(?:\.\d+)?(?:ms|s)\b/.test(toolFooter), "single-call restored execution duration is unavailable");
    assert.ok(!text.includes("0ms"));
    assert.ok(!/\(ctrl\+o\)/.test(text));
    assert.ok(!/Commentary.*(?:ms|s)\b/.test(text));
    controller.dispose();
  }
});

test("rebuilt parallel tools never inherit assistant or whole-batch durations", () => {
  const chat = new Container(); const controller = new TranscriptGrouping(chat, theme, () => {});
  assert.ok(controller.install()); controller.rebuilding++;
  const m = { role: "assistant", timestamp: 1000, stopReason: "toolUse", content: [
    { type: "toolCall", id: "slow" }, { type: "toolCall", id: "fast" },
  ] };
  controller.prepareRebuild([m,
    { role: "toolResult", toolCallId: "slow", timestamp: 13011 },
    { role: "toolResult", toolCallId: "fast", timestamp: 13012 },
  ]);
  controller.beforeMessage(m);
  chat.addChild(new Pi.AssistantMessageComponent(m as never));
  for (const id of ["slow", "fast"]) {
    const c = new Pi.ToolExecutionComponent("fixture_hold", id, {}, {}, undefined, nativeUi, process.cwd());
    chat.addChild(c); c.updateResult({ content: [{ type: "text", text: "body" }], isError: false });
  }
  controller.rebuilding--;
  const group = controller.frames[0].group; group.setLayerExpanded(true);
  const rows = plain(group).split("\n").filter((line) => line.includes("1 line"));
  assert.equal(rows.length, 2);
  assert.ok(rows.every((line) => !/12\.01|12\.02|\d+ms|\d\d:\d\d:\d\d/.test(line)));
  assert.equal(controller.frames[0].first, 1000); assert.equal(controller.frames[0].last, 13012);
  assert.ok(plain(group).includes("12s"), "the recorded run span remains available");
  controller.dispose();
});

test("D11 live and rebuilt tool-only/thought-only members remain uncounted and preserve timing/order", () => {
  for (const rebuilding of [false, true]) {
    for (const thought of [false, true]) {
      const chat = new Container();
      const controller = new TranscriptGrouping(chat, theme, () => {});
      assert.ok(controller.install());
      if (rebuilding) controller.rebuilding++; else controller.begin();
      const message = { role: "assistant", timestamp: 1000, stopReason: "toolUse", content: [
        ...(thought ? [{ type: "thinking", thinking: "Reasoning fixture" }] : []),
        { type: "toolCall", id: "tool", name: "fixture_hold", arguments: {} },
      ] };
      const result = { role: "toolResult", timestamp: 2500, toolCallId: "tool", content: [{ type: "text", text: "body" }] };
      controller.prepareRebuild([message, result]); controller.beforeMessage(message);
      const member = new Pi.AssistantMessageComponent(message as never); chat.addChild(member);
      const tool = component(); chat.addChild(tool); tool.updateResult({ content: [{ type: "text", text: "body" }], isError: false });
      if (rebuilding) controller.rebuilding--;
      const group = controller.frames[0].group; group.setLayerExpanded(true);
      assert.equal(group.counts.notes, 0);
      assert.equal(group.children[0], member, "timestamp-bearing original member stays in order");
      const text = plain(group);
      assert.ok(!text.includes("Commentary")); assert.ok(!text.includes("0 lines"));
      assert.equal(text.includes("Thought"), thought);
      const view = group.entries[0] as CommentaryRunChild;
      assert.equal(view.kind, "row");
      if (thought) {
        const regions = view.thoughtLayout(116);
        assert.equal(regions[0].start, 0); assert.equal(regions[0].x, 0); assert.equal(regions[0].width, 116);
        regions[0].component.setExpanded(true);
        assert.ok(plain(group).includes("Reasoning fixture"));
        assert.equal(group.counts.notes, 0);
      } else assert.deepEqual(view.render(116), []);
      // OLD: a hidden member's clock leaked into the header. NEW (decision A): row 1 carries the Run's own start
      // clock; a hidden member does not change it, so the hidden member's time is never the one shown.
      if (rebuilding) assert.equal(controller.frames[0].group.model.displayTime, 1000, "first Run member time still excludes hidden members");
      assert.doesNotMatch(text.split("\n")[0], /\b\d\d:\d\d:\d\d\b/);
      controller.dispose();
    }
  }
});

test("D11 dynamically creates a commentary shell when visible text arrives after empty streaming content", () => {
  const chat = new Container();
  const controller = new TranscriptGrouping(chat, theme, () => {});
  assert.ok(controller.install()); controller.begin();
  const initial = { role: "assistant", timestamp: 1000, stopReason: "pending", content: [{ type: "toolCall", id: "tool", name: "fixture_hold", arguments: {} }] };
  controller.beforeMessage(initial);
  const stream = new Pi.AssistantMessageComponent(initial as never); chat.addChild(stream); chat.addChild(component());
  const group = controller.frames[0].group;
  assert.equal(group.counts.notes, 0); assert.ok(!plain(group).includes("Commentary"));
  stream.updateContent({ ...initial, content: [{ type: "text", text: "Now visible commentary" }, ...initial.content] } as never, true);
  assert.equal(group.counts.notes, 1); assert.match(plain(group), /Commentary Now visible commentary/);
  const view = group.entries[0] as CommentaryRunChild;
  view.setGroupExpanded(true);
  assert.equal((stream as any).__visorThinkExpanded, undefined);
  assert.ok(plain(group).includes("Now visible commentary"));
  assert.equal(group.children[0], stream);
  controller.dispose();
});

test("hook failure leaves the original flat tree and emits one notice", () => {
  const chat = new Container();
  const row = new Text("native flat", 0, 0); chat.addChild(row);
  Object.defineProperty(chat, "addChild", { value: chat.addChild, writable: false, configurable: false });
  const notices: string[] = [];
  const controller = new TranscriptGrouping(chat, theme, (notice) => notices.push(notice));
  assert.equal(controller.install(), false);
  assert.equal(controller.install(), false);
  assert.deepEqual(chat.children, [row]);
  assert.equal(notices.length, 1);
  assert.match(notices[0], /transcript stays flat/);
});

test("reload owner handoff recaptures retained mode/UI before rebuild without another UI factory call", () => {
  const chat = new Container(); const notice: string[] = [];
  const mode: any = { chatContainer: chat, pendingTools: new Map(), ui: { requestRender() {} },
    handleEvent: async () => {}, addMessageToChat() {}, renderSessionItems() {}, addCustomEntryToChat() {}, showStatus() {} };
  const handlers = new Map<string, (...args: any[]) => void>();
  const pi = { on: (event: string, handler: (...args: any[]) => void) => { handlers.set(event, handler); } } as never;
  const old = new RunGrouping(); old.install(pi, {} as any); old.capture(mode, { theme: theme(), notify: (text: string) => notice.push(text) });
  const previous = groupingForMode(mode)!;
  handlers.get("session_shutdown")!({ reason: "reload" });
  assert.equal(groupingForMode(mode), undefined);
  const next = new RunGrouping(); next.install(pi, {} as any);
  const current = groupingForMode(mode)!;
  assert.ok(current, "new install must capture before beforeSessionStart rebuild");
  assert.notEqual(current, previous);
  chat.clear(); chat.addChild(assistant(1000)); chat.addChild(component());
  assert.equal(current.frames.length, 1); assert.equal(current.frames[0].group.expanded, false);
  current.begin(); current.boundary(); chat.addChild(assistant(2000)); chat.addChild(component("new-tool"));
  assert.equal(current.frames.length, 2);
  assert.equal(current.frames[1].group.counts.tools, 1);
  assert.deepEqual(notice, []);
  handlers.get("session_shutdown")!({ reason: "quit" });
  assert.equal(groupingForMode(mode), undefined);
});

test("live instance capture is idempotent; native status duplicate detection and custom splice see grouped children", () => {
  const chat = new Container();
  const notify: string[] = [];
  const nativeStatus = (Pi.InteractiveMode.prototype as any).showStatus;
  const mode: any = { chatContainer: chat, pendingTools: new Map(), ui: { requestRender() {} },
    handleEvent: async () => {}, addMessageToChat() {}, renderSessionItems() {}, showStatus: nativeStatus,
    addCustomEntryToChat(component: Component) { const index = this.chatContainer.children.indexOf(this.streamingComponent); if (index >= 0) this.chatContainer.children.splice(index, 0, component); else this.chatContainer.addChild(component); },
  };
  const grouping = new RunGrouping();
  grouping.capture(mode, { theme: theme(), notify: (message: string) => notify.push(message) });
  const first = groupingForMode(mode)!;
  grouping.capture(mode, { theme: theme(), notify() {} });
  assert.equal(groupingForMode(mode), first);
  first.begin();
  const note = assistant(1000); mode.streamingComponent = note; chat.addChild(note); chat.addChild(component());
  mode.showStatus("one status"); mode.showStatus("replacement status");
  assert.equal(first.frames[0].group.entries.filter((entry) => entry.kind === "row").length, 2);
  assert.ok(plain(first.frames[0].group).includes("replacement status"));
  const custom = new Text("custom before commentary", 0, 0);
  mode.addCustomEntryToChat(custom);
  assert.equal(first.frames[0].group.children[0], custom);
  grouping.dispose();
  assert.equal(groupingForMode(mode), undefined);
  assert.ok(chat.children.includes(note));
  assert.equal(mode.showStatus, nativeStatus);
  assert.deepEqual(notify, []);
  // Reload takes a new owner and a fresh local state, not another wrapper layer.
  chat.clear();
  const reloaded = new RunGrouping();
  reloaded.capture(mode, { theme: theme(), notify() {} });
  const next = groupingForMode(mode)!;
  assert.notEqual(next, first);
  next.begin(); chat.addChild(assistant(2000)); chat.addChild(component());
  assert.equal(next.frames.length, 1);
  assert.equal(next.frames[0].group.counts.tools, 1);
  reloaded.dispose();
  assert.equal(groupingForMode(mode), undefined);
  assert.equal(mode.showStatus, nativeStatus);
});

// ── Per-run tokens (0.2.3) ───────────────────────────────────────────────────
const usage = (input: number, cacheRead: number, output: number) => ({ input, cacheRead, cacheWrite: 0, output, totalTokens: 0 });
const toolTurn = (timestamp: number, id: string, u: ReturnType<typeof usage>) => ({ role: "assistant", timestamp, stopReason: "toolUse", usage: u,
  content: [{ type: "text", text: "Commentary " + id }, { type: "toolCall", id, name: "fixture_hold", arguments: {} }] });
const finalTurn = (timestamp: number, u: ReturnType<typeof usage>) => ({ role: "assistant", timestamp, stopReason: "stop", usage: u, content: [{ type: "text", text: "Done" }] });
const userTurn = (timestamp: number, text: string) => ({ role: "user", timestamp, content: [{ type: "text", text }] });
const turnHistory = () => [userTurn(900, "go"), toolTurn(1000, "a", usage(100, 2000, 30)), toolTurn(2000, "b", usage(10, 3000, 5)),
  userTurn(3000, "steer"), toolTurn(3100, "c", usage(7, 8, 9)), finalTurn(4000, usage(50, 1000, 20))];
const nativeTool = (id: string) => new Pi.ToolExecutionComponent("fixture_hold", id, {}, {}, undefined, nativeUi, process.cwd());

/** A mode that adds components the way Pi does, live (events) and when rebuilding history. */
function usageMode(showWarning?: (message: string) => void) {
  const chat = new Container();
  const mode: any = { chatContainer: chat, pendingTools: new Map(), ui: { requestRender() {} }, showStatus() {}, addCustomEntryToChat() {},
    async handleEvent(event: any) {
      const message = event.message;
      if (event.type === "message_start" && message.role === "assistant") { this.streamingComponent = new Pi.AssistantMessageComponent(undefined); chat.addChild(this.streamingComponent); }
      else if (event.type === "message_start" && message.role === "user") chat.addChild(new Pi.UserMessageComponent("user"));
      else if (event.type === "message_end" && message.role === "assistant") {
        this.streamingComponent.updateContent(message, false);
        for (const call of message.content.filter((block: any) => block.type === "toolCall")) chat.addChild(nativeTool(call.id));
      }
    },
    addMessageToChat(message: any) {
      if (message.role === "user") { chat.addChild(new Pi.UserMessageComponent("user")); return; }
      chat.addChild(new Pi.AssistantMessageComponent(message));
      for (const call of message.content.filter((block: any) => block.type === "toolCall")) chat.addChild(nativeTool(call.id));
    },
    renderSessionItems(items: any[]) { chat.clear(); for (const item of items) this.addMessageToChat(item); },
  };
  if (showWarning) Object.assign(mode, { showWarning, outputPad: 3,
    showStatus: (Pi.InteractiveMode.prototype as any).showStatus,
    showError: (Pi.InteractiveMode.prototype as any).showError,
  });
  const grouping = new RunGrouping();
  grouping.capture(mode, { theme: theme(), notify() {} });
  return { mode, chat, grouping, controller: groupingForMode(mode)! };
}

const nativeWarning = (Pi.InteractiveMode.prototype as any).showWarning;
const warningBody = "synthetic warning for wrapping across several columns";
const withoutGuide = (row: string) => row.replace(/^\x1b\[[0-9;]+m│\x1b\[39m /, "");
const warningLines = (rows: readonly string[]) => rows.map((row) => stripTerminalSequences(row).replace(/^ [│╎]/, "").replace(/^[│╎]/, "").trim());

function warningRun(showWarning = nativeWarning) {
  const h = usageMode(showWarning);
  h.controller.begin();
  const tool = component(); h.chat.addChild(tool);
  tool.updateResult({ content: [{ type: "text", text: "fixture result" }], isError: false });
  const group = h.controller.frames[0].group;
  group.setLayerExpanded(true);
  return { ...h, group };
}

for (const method of ["showWarning", "showStatus", "showError"]) test(`native notice spacing: ${method} between tool result and Thought`, () => {
  const { mode, grouping, group } = warningRun();
  try {
    mode[method](warningBody);
    const warning = group.entries.at(-1)!.component;
    if (method === "showError") assert.equal((warning as any).paddingX, 3);
    const thought = new Pi.AssistantMessageComponent({ role: "assistant", content: [{ type: "thinking", thinking: "synthetic reasoning" }], stopReason: "stop" } as never);
    group.addCommentary(thought);
    const rows = group.render(100), plain = warningLines(rows);
    const w = plain.findIndex((line) => line.includes(warningBody));
    const t = plain.findIndex((line) => line.includes("Thought"));
    assert.ok(w > 0 && t > w, plain.join("\n"));
    let above = 0;
    while (plain[w - above - 1] === "") above++;
    assert.equal(plain.filter((line) => line.includes(warningBody)).length, 1);
    const raw = warning.render(98).find((line) => line.includes(warningBody))!;
    assert.ok(raw.includes("\x1b["));
    assert.equal(withoutGuide(rows[w]), raw);
    const spacing = [above, t - w - 1];
    console.log(`${method} spacing (above/below):`, spacing.join("/"));
    assert.deepEqual(spacing, [1, 1]);
    group.setLayerExpanded(false);
    assert.ok(!group.render(100).some((row) => row.includes(warningBody)));
    group.setLayerExpanded(true);
    assert.deepEqual(group.render(100), rows);
    const click = (y: number) => group.handleMouse({ type: "click", button: "left", x: 5, y, screenX: 5, screenY: y,
      width: 100, height: rows.length, shift: false, alt: false, ctrl: false });
    assert.equal(click(w), undefined);
    assert.equal(click(w + 1), undefined);
    assert.equal(click(t)?.handled, true);
    assert.ok(group.render(100).some((line) => line.includes("synthetic reasoning")));
  } finally { grouping.dispose(); }
});

test("consecutive native warnings keep wrapped native rows and share one separator", () => {
  const { mode, grouping, group } = warningRun();
  try {
    mode.showWarning(warningBody); mode.showWarning("second synthetic warning");
    const width = 30, rows = group.render(width);
    const first = group.entries[2].component.render(width - 4);
    const second = group.entries[4].component.render(width - 4);
    assert.ok(first.length > 1);
    const start = rows.findIndex((line) => withoutGuide(line).slice(0, -2) === first[0]);
    assert.ok(start >= 0);
    assert.deepEqual(rows.slice(start, start + first.length).map((line) => withoutGuide(line).slice(0, -2)), first);
    assert.equal(warningLines([rows[start + first.length]])[0], "");
    assert.deepEqual(rows.slice(start + first.length + 1, start + first.length + 1 + second.length).map((line) => withoutGuide(line).slice(0, -2)), second);
  } finally { grouping.dispose(); }
});

test("native Warning spacer becomes visible again when its paired row is no longer adjacent", () => {
  const { mode, grouping, group, chat } = warningRun();
  try {
    mode.showWarning(warningBody);
    const warning = group.entries.at(-1)!.component;
    chat.removeChild(warning);
    chat.addChild(new Text("replacement", 1, 0));
    const lines = warningLines(group.render(100));
    const replacement = lines.indexOf("replacement");
    assert.ok(replacement > 3);
    assert.deepEqual(lines.slice(replacement - 3, replacement), ["", "", ""]);
    assert.notEqual(lines[replacement - 4], "");
    (Pi.InteractiveMode.prototype as any).showError.call(mode, "synthetic error");
    const withError = warningLines(group.render(100));
    const error = withError.findIndex((line) => line.includes("synthetic error"));
    assert.deepEqual(withError.slice(error - 3, error), ["", "", ""]);
    assert.equal(withError[error - 4], "replacement");
  } finally { grouping.dispose(); }
});

test("native notice spacing: continuous info coalesces, mixed wrapping preserves native rows", () => {
  const { mode, grouping, group } = warningRun();
  try {
    mode.showStatus("old info");
    const pair = [mode.lastStatusSpacer, mode.lastStatusText];
    const count = group.entries.length;
    mode.showStatus(warningBody);
    assert.equal(mode.lastStatusSpacer, pair[0]);
    assert.equal(mode.lastStatusText, pair[1]);
    assert.equal(group.entries.length, count);
    // Pi paints the updated status before the next status call.
    const firstPaint = pair[1].render(28).map(stripTerminalSequences).map((row: string) => row.trim());
    assert.ok(firstPaint.length > 1);
    assert.equal(firstPaint.join(" "), warningBody);
    mode.showWarning("mixed warning body"); mode.showError("mixed error body"); mode.showStatus("new info after error");
    assert.notEqual(mode.lastStatusText, pair[1]);
    const rows = group.render(30).map(withoutGuide);
    const notices = group.entries.filter((e) => e.component.constructor.name === "ThemedText");
    assert.equal(notices.length, 4);
    let at = rows.indexOf(notices[0].component.render(28)[0]);
    assert.ok(at > 0);
    assert.ok(notices[0].component.render(28).length > 1);
    for (const [index, entry] of notices.entries()) {
      const native = entry.component.render(28);
      assert.deepEqual(rows.slice(at, at + native.length), native);
      at += native.length;
      if (index < notices.length - 1) assert.equal(rows[at++].trim(), "");
    }
    assert.match(rows[at], /Collapse/);
    assert.ok(!rows.some((row) => row.includes("old info")));
  } finally { grouping.dispose(); }
});

for (const method of ["showWarning", "showStatus", "showError"]) test(`native notice spacing: ${method} moves with provisional rows`, () => {
  const { mode, grouping, chat, controller } = usageMode(nativeWarning);
  try {
    controller.begin();
    const message = { role: "assistant", content: [], stopReason: "pending" };
    controller.beforeMessage(message as never);
    const assistant = new Pi.AssistantMessageComponent(undefined);
    chat.addChild(assistant);
    mode[method](warningBody);
    const pair = chat.children.slice(-2);
    assert.equal(chat.children.length, 3);
    assert.deepEqual(pair[0].render(100), [""]);
    chat.addChild(component());
    const group = controller.frames[0].group;
    group.setLayerExpanded(true);
    assert.ok(group.children.includes(pair[0]) && group.children.includes(pair[1]));
    const lines = warningLines(group.render(100));
    const index = lines.findIndex((row) => row.includes(warningBody));
    assert.equal(index, 2, lines.join("\n"));
  } finally { grouping.dispose(); }
});

test("native info indentation matches direct Run arrival without changing flat padding or cached text", () => {
  const { mode, grouping, chat, controller } = usageMode(nativeWarning);
  const message = "notification wraps onto another line in a narrow Run";
  try {
    mode.outputPad = 1; // Visor promotes the native default to the usual 2 columns.
    controller.begin();
    controller.beforeMessage({ role: "assistant", content: [], stopReason: "pending" } as never);
    chat.addChild(new Pi.AssistantMessageComponent(undefined));
    mode.showStatus(`MOVED ${message}`);
    const moved: Text = mode.lastStatusText;
    assert.equal(stripTerminalSequences(moved.render(100)[0]).indexOf("MOVED"), 2);
    // A later native status must not replace the earlier status's already painted text.
    chat.addChild(new Text("intervening flat row", 0, 0));
    mode.showStatus("SECOND native info");
    const second: Text = mode.lastStatusText;
    second.render(100);
    chat.addChild(component());
    const group = controller.frames[0].group;
    group.setLayerExpanded(true);
    mode.showStatus(`FRESH ${message}`);
    const fresh: Text = mode.lastStatusText;
    const rows = group.render(30).map(stripTerminalSequences);
    const forNotice = (text: Text) => {
      const region = group.childRows.find((row) => row.child.component === text)!;
      return rows.slice(region.start, region.start + region.height);
    };
    const movedRows = forNotice(moved), freshRows = forNotice(fresh);
    const columns = [movedRows[0].indexOf("MOVED"), freshRows[0].indexOf("FRESH")];
    console.log("info indentation (moved/direct):", columns.join("/"));
    assert.deepEqual(columns, [2, 2]);
    assert.ok(movedRows.length > 1);
    assert.deepEqual(movedRows, freshRows.map((row) => row.replace("FRESH", "MOVED")));
    assert.equal(forNotice(second)[0].indexOf("SECOND"), 2);
    assert.equal(stripTerminalSequences(moved.render(100)[0]).indexOf("MOVED"), 2, "Run rendering must not change native flat padding or cached text");
    grouping.dispose();
    assert.ok(chat.children.includes(moved));
    assert.equal(stripTerminalSequences(moved.render(100)[0]).indexOf("MOVED"), 2);
  } finally { grouping.dispose(); }
});

test("native Warning outside Run, unrecognized insertion, and capture teardown stay native", () => {
  const flat = usageMode(nativeWarning);
  try {
    const original = new Container();
    nativeWarning.call({ chatContainer: original, ui: flat.mode.ui }, warningBody);
    flat.mode.showWarning(warningBody);
    assert.deepEqual(flat.chat.render(50), original.render(50));
  } finally { flat.grouping.dispose(); }
  assert.equal(flat.mode.showWarning, nativeWarning);
  flat.chat.clear(); flat.mode.showWarning(warningBody);
  assert.equal(flat.chat.children.length, 2);
  flat.grouping.capture(flat.mode, { theme: theme(), notify() {} });
  flat.grouping.dispose();
  assert.equal(flat.mode.showWarning, nativeWarning);

  const failed = warningRun(function (this: any, text: string) {
    this.chatContainer.addChild(new Spacer(1));
    this.chatContainer.addChild(new Text(text, 1, 0));
    return 42;
  });
  try {
    assert.equal(failed.mode.showWarning(warningBody), 42);
    const lines = warningLines(failed.group.render(100));
    const w = lines.findIndex((line) => line.includes(warningBody));
    assert.ok(w > 3);
    assert.deepEqual(lines.slice(w - 3, w), ["", "", ""]);
    assert.notEqual(lines[w - 4], "");
  } finally { failed.grouping.dispose(); }
});
// The Run's usage now lives on RunModel (cacheRead kept separate from cacheWrite). The fixtures only set cacheRead,
// so mapping cacheRead to the legacy `cache` field keeps every expected number unchanged.
const tokensOf = (controller: TranscriptGrouping) => controller.frames.map((frame) => {
  const u = frame.group.model.usage;
  return u.input === undefined && u.output === undefined && u.cacheRead === undefined ? undefined
    : { input: u.input ?? 0, cache: u.cacheRead ?? 0, output: u.output ?? 0 };
});

test("per-run tokens: two runs in one turn sum separately, and a rebuild from history gives the same numbers once", async () => {
  const expected = [{ input: 110, cache: 5000, output: 35 }, { input: 57, cache: 1008, output: 29 }];
  const live = usageMode();
  live.controller.begin();
  for (const item of turnHistory()) {
    for (const type of item.role === "assistant" ? ["message_start", "message_end"] : ["message_start"]) await live.mode.handleEvent({ type, message: item });
  }
  live.controller.finish();
  assert.deepEqual(tokensOf(live.controller), expected, "live: the final response counts toward the run it ends");
  assert.match(plain(live.controller.frames[0].group), /in 110 · cache 5\.0k · out 35/);
  assert.match(plain(live.controller.frames[1].group), /in 57 · cache 1\.0k · out 29/);

  const rebuilt = usageMode();
  rebuilt.mode.renderSessionItems(turnHistory());
  assert.deepEqual(tokensOf(rebuilt.controller), expected, "rebuilt from history");
  rebuilt.mode.renderSessionItems(turnHistory());
  assert.deepEqual(tokensOf(rebuilt.controller), expected, "a second rebuild replaces the frames and does not add to them");
  const again = toolTurn(5000, "d", usage(10, 0, 0));
  rebuilt.controller.addUsage(again as never); rebuilt.controller.addUsage(again as never);
  assert.equal(rebuilt.controller.frames.at(-1)!.group.model.usage.input, 57 + 10, "one message object counts once, in the run open at that moment");
  live.grouping.dispose(); rebuilt.grouping.dispose();
});

test("per-run tokens: a turn without tools has no frame, and zero usage leaves the block without a token segment", async () => {
  const flat = usageMode();
  flat.controller.begin();
  await flat.mode.handleEvent({ type: "message_start", message: userTurn(1, "hi") });
  const direct = finalTurn(2, usage(5, 5, 5));
  await flat.mode.handleEvent({ type: "message_start", message: direct }); await flat.mode.handleEvent({ type: "message_end", message: direct });
  assert.equal(flat.controller.frames.length, 0);
  flat.grouping.dispose();

  const zero = usageMode();
  zero.mode.renderSessionItems([userTurn(1, "go"), toolTurn(2, "z", usage(0, 0, 0))]);
  // Fact layer: a reported zero is a known zero (architecture §7: unknown stays absent, a real 0 is recorded).
  assert.deepEqual(tokensOf(zero.controller), [{ input: 0, cache: 0, output: 0 }]);
  // Presentation layer: an all-zero usage draws no token segment.
  assert.doesNotMatch(plain(zero.controller.frames[0].group), /in 0 ·|out 0/);
  assert.ok(!plain(zero.controller.frames[0].group).includes("↑"));
  zero.grouping.dispose();
});

test("legacy AGY live events group in Visor; persisted entries without an API v1 claim stay with Native renderer", async () => {
  const { mode, chat, controller, grouping } = usageMode();
  let customFallbackCalls = 0;
  // Wrap a fresh RunGrouping so custom entry fallback counter is under the wrapper.
  grouping.dispose();
  mode.addCustomEntryToChat = () => { customFallbackCalls++; };
  const captured = new RunGrouping();
  captured.capture(mode, { theme: theme(), notify() {} });
  const live = groupingForMode(mode)!;

  live.begin();
  await mode.handleEvent({ type: "agent_start" });
  await mode.handleEvent({ type: "message_start", message: userTurn(100, "run agy tools") });
  const partialAssistant = { role: "assistant", timestamp: 200, stopReason: "pending", content: [{ type: "thinking", thinking: "plan" }] };
  await mode.handleEvent({ type: "message_start", message: partialAssistant });

  assert.equal(live.upsertExternalTool({
    toolCallId: "agy-1",
    toolName: "bash",
    args: { command: "false" },
    status: "in_progress",
    isError: false,
    timestamp: 210,
  }, mode.streamingComponent), true);
  assert.equal(live.pendingExternalCount(), 1);
  // Final text delta while external tool is still pending must NOT prematurely collapse.
  await mode.handleEvent({ type: "message_update", message: partialAssistant, assistantMessageEvent: { type: "text_delta", delta: "wait" } });
  assert.equal(live.frames[0].group.expanded, true);

  assert.equal(live.upsertExternalTool({
    toolCallId: "agy-1",
    toolName: "bash",
    args: { command: "false" },
    status: "failed",
    exitCode: 1,
    outputText: "exit 1",
    isError: true,
    durationMs: 42,
    timestamp: 210,
  }, mode.streamingComponent), true);
  assert.equal(live.pendingExternalCount(), 0);
  // OLD (v2): once pending external tools hit 0, streamed reply text tentatively collapsed Run 1.
  // NEW (architecture v3 §3): streamed prose never changes the Run layer; only agent_settled may collapse it.
  await mode.handleEvent({ type: "message_update", message: partialAssistant, assistantMessageEvent: { type: "text_delta", delta: "Done." } });
  assert.equal(live.frames[0].group.expanded, true);

  // Without a discovered v1 API, the persisted custom entry remains with Native's base renderer.
  mode.addCustomEntryToChat({
    type: "custom",
    customType: "pi-agy-native-tools",
    timestamp: new Date(200).toISOString(),
    data: { toolCalls: [{ id: "agy-1", name: "run_command", status: "failed", exitCode: 1 }] },
  });
  assert.equal(customFallbackCalls, 1);
  assert.equal(live.frames[0].group.counts.tools, 1);

  const finalMsg = { ...finalTurn(300, usage(200, 1000, 50)) };
  await mode.handleEvent({ type: "message_end", message: finalMsg });
  await mode.handleEvent({ type: "agent_settled" });
  assert.equal(live.frames.length, 1);
  assert.equal(live.frames[0].group.counts.errors, 1);
  assert.match(plain(live.frames[0].group), /1 error/);
  assert.match(plain(live.frames[0].group), /in 200 · cache 1\.0k · out 50/);
  assert.ok(chat.children.indexOf(live.frames[0].group) < chat.children.findIndex((c) => c.constructor.name === "AssistantMessageComponent"));

  // Rebuilding legacy history leaves the custom entry to Native; Visor does not duplicate or hide it.
  mode.renderSessionItems([userTurn(100, "run agy tools")]);
  mode.addCustomEntryToChat({
    type: "custom",
    customType: "pi-agy-native-tools",
    timestamp: "2026-11-15T12:00:00.000Z",
    data: {
      durationMs: 1200,
      toolCalls: [
        { id: "r1", name: "run_command", status: "failed", exitCode: 1, outputText: "boom", durationMs: 400 },
        { id: "r2", name: "write_file", rawArgs: { path: "/tmp/a.md", content: "hi" }, status: "completed", durationMs: 300 },
      ],
    },
  });
  mode.addMessageToChat(finalTurn(300, usage(80, 0, 12)));
  assert.equal(customFallbackCalls, 2);
  assert.equal(live.frames.length, 0, "unclaimed legacy history is never mounted or suppressed by Visor");
  captured.dispose();
});

test("P0 review: final body terminal attachment remains gray/dim while fixed status uses text", () => {
  const roles: Array<[string, string]> = [];
  const themed = new Proxy(theme(), { get(target, property) {
    if (property === "fg") return (role: string, text: string) => { roles.push([role, text]); return target.fg(role as never, text); };
    return Reflect.get(target, property, target);
  } });
  const message = finalTurn(2000, usage(1, 0, 1)); const boundary = userTurn(500, "synthetic user");
  const branch: FooterEntry[] = [{ type: "message", id: "user", message: boundary }, { type: "message", id: "answer", message }];
  const store = new TurnFooterStore({ sessionKey: () => "synthetic", branch: () => branch,
    append: (data) => { branch.push({ type: "custom", id: "footer", customType: "pi-visor:turn-footer", data }); } });
  const chat = new Container(); const controller = new TranscriptGrouping(chat, () => themed, () => {}, Date.now, undefined, store);
  try {
    assert.equal(controller.install(), true); controller.beforeMessage(boundary); controller.begin(); controller.beginActivity(1);
    controller.beforeMessage(message); const body = new Pi.AssistantMessageComponent(message as never);
    chat.addChild(body); controller.endAssistant(body, message);
    controller.completeActivity({ id: 1, source: "pi", phase: "idle", submittedAt: 500, respondedAt: 1000, endedAt: 2000, outcome: "completed" }, store.fence(1));
    body.render(80);
    assert.deepEqual(roles.filter(([, text]) => text === "Completed · 1s"), [["dim", "Completed · 1s"]]);
  } finally { controller.dispose(); }
});

test("A: footer rendering uses durable frozen facts; metadata-free old history never invents first-response timing", async () => {
  const { mode, chat, controller, grouping } = usageMode();

  // 1. Rendering an ended message is not whole-request settlement. Unit-level frozen facts are supplied below;
  // the real TurnBar → host lifecycle wiring is exercised by the actual dual-entry joint tests.
  controller.begin();
  await mode.handleEvent({ type: "agent_start" });
  controller.beginActivity(1);
  await mode.handleEvent({ type: "message_start", message: userTurn(100, "hello") });
  const textOnlyTs = 1_700_000_000_000;
  const textOnlyMsg = finalTurn(textOnlyTs, usage(10, 0, 5));
  await mode.handleEvent({ type: "message_start", message: textOnlyMsg });
  await mode.handleEvent({ type: "message_end", message: textOnlyMsg });
  await mode.handleEvent({ type: "agent_settled" });

  assert.equal(controller.frames.length, 0);
  const firstReply = chat.children.find((c) => c.constructor.name === "AssistantMessageComponent")!;
  assert.ok(firstReply);
  assert.equal(stripTerminalSequences(firstReply.render(80).at(-1)!).trim(), "Done", "no render-time inferred completion");
  // This unit test supplies a decoded durable fact; actual appendEntry wiring and disk recovery have separate tests.
  mode.sessionManager = { getBranch: () => [{ type: "message", id: "answer", message: textOnlyMsg }] };
  const record = { entryId: "footer", data: { schemaVersion: 1 as const, boundaryEntryId: "user", target: { kind: "answer" as const, entryId: "answer" }, outcome: "completed" as const, durationMs: 72_000 } };
  controller.mountFooter(record); controller.mountFooter(record);
  const replyLines = firstReply.render(80);
  assert.equal(replyLines.filter((line) => stripTerminalSequences(line).includes("Completed")).length, 1);
  const replyPlain = replyLines.map((l) => stripTerminalSequences(l).trimEnd());
  const summary = replyPlain.at(-1)!;
  assert.equal(summary.trim(), "Completed · 1m 12s");
  assert.ok(!replyPlain.some((l) => l.trim() === formatTime(textOnlyTs)), "no wall-clock row");
  // The summary is plain left-aligned text: it never pads to the full width like the old right-aligned clock did.
  assert.ok(visibleWidth(replyLines.at(-1)!) <= 80, "summary fits within the width");
  assert.equal(stripTerminalSequences(replyLines.at(-1)!).search(/\S/), (firstReply as any).outputPad, "aligned with native body padding");

  // 2. Live streaming text followed by an external tool drops the standalone clock so RunGroup owns the single clock.
  controller.begin();
  await mode.handleEvent({ type: "agent_start" });
  await mode.handleEvent({ type: "message_start", message: userTurn(textOnlyTs + 5_000, "now call tool") });
  const partialTs = textOnlyTs + 6_000;
  const partialAssistant = { role: "assistant", timestamp: partialTs, stopReason: "pending", content: [{ type: "text", text: "Let me check" }] };
  await mode.handleEvent({ type: "message_start", message: partialAssistant });
  const partialComponent = mode.streamingComponent as Pi.AssistantMessageComponent;
  partialComponent.updateContent(partialAssistant as never, true);
  // OLD (v2): a streaming reply showed its wall clock on row 0. NEW (Gate 1): no clock and no summary while the
  // reply is still streaming; the summary appears only once the request has ended.
  assert.ok(!stripTerminalSequences(partialComponent.render(80)[0]).includes(formatTime(partialTs)), "no clock while streaming");

  assert.equal(
    controller.upsertExternalTool({ toolCallId: "ext-1", toolName: "bash", args: { command: "ls" }, status: "completed", timestamp: partialTs + 100 }, partialComponent),
    true,
  );
  assert.equal(controller.frames.length, 1);
  assert.equal(stripTerminalSequences(partialComponent.render(80)[0]).trim(), "");
  assert.equal(controller.frames[0].group.model.displayTime, textOnlyTs + 5_000, "user boundary timing facts are retained");
  assert.doesNotMatch(plain(controller.frames[0].group).split("\n")[0], /\b\d\d:\d\d:\d\d\b/);

  await mode.handleEvent({ type: "agent_settled" });

  // 3. Rebuild decorates only the user rows, without inferring any new footer facts.
  const t1 = textOnlyTs + 10_000;
  const t2 = textOnlyTs + 20_000;
  const t3 = textOnlyTs + 25_000;
  mode.renderSessionItems([
    userTurn(t1 - 100, "plain"),
    finalTurn(t1, usage(5, 0, 5)),
    userTurn(t2 - 100, "with tool"),
    toolTurn(t2, "tool-r", usage(10, 0, 5)),
    finalTurn(t3, usage(10, 0, 5)),
  ]);
  const assistantChildren = chat.children.filter((c) => c.constructor.name === "AssistantMessageComponent");
  assert.equal(assistantChildren.length, 2);
  // Metadata-free historical stopReason is only a message outcome, not proof of outer settlement.
  assert.equal(stripTerminalSequences(assistantChildren[0].render(80).at(-1)!).trim(), "Done", "no inferred old-history footer");
  assert.equal(stripTerminalSequences(assistantChildren[1].render(80).at(-1)!).trim(), "Done", "no inferred tool-round footer without metadata");
  assert.equal(controller.frames[0].group.model.displayTime, t2 - 100);
  const userRows = chat.children.filter((c) => c.constructor.name === "UserMessageComponent");
  assert.deepEqual(userRows.map((c) => stripTerminalSequences(c.render(80)[0]).trim()), [formatTime(t1 - 100), formatTime(t2 - 100)]);
  assert.doesNotMatch(plain(controller.frames[0].group).split("\n")[0], /\b\d\d:\d\d:\d\d\b/);
  mode.renderSessionItems([userTurn(t3 - 2000, "historical plain"), finalTurn(t3, usage(10, 0, 5))]);
  assert.equal(stripTerminalSequences(chat.children.at(-1)!.render(80).at(-1)!).trim(), "Done", "timestamp gap cannot manufacture old-history first-response timing");

  grouping.dispose();
});
