/**
 * Stage V1 prototype: a Visor Run group mounts native-plain and mock-AGY tools into one transcript,
 * updates them in place, suppresses a persisted entry once by requestId, and unwinds cleanly.
 * Everything runs against a fake NativeUiApi; no cross-package import.
 */
import assert from "node:assert/strict";
import { before, test } from "node:test";
import * as Pi from "@earendil-works/pi-coding-agent";
import { Container, Text, stripTerminalSequences } from "@earendil-works/pi-tui";
import { PiHost } from "../src/pi-host.js";
import { RunGrouping, TranscriptGrouping, groupingForMode } from "../src/run-integration.js";
import { RunGroup } from "../src/run-group.js";
import { ThinkingManager } from "../src/thinking.js";
import { patchToolExecutionComponent } from "../src/tool-display.js";
import type { NativeUiApi, RequestSnapshot } from "../src/agy-adapter.js";

const themeModule = await import(new URL("./modes/interactive/theme/theme.js", import.meta.resolve("@earendil-works/pi-coding-agent")).href);
Pi.initTheme("dark");
const theme = () => themeModule.theme;
const ui = { requestRender() {} } as never;
const plain = (lines: string[]) => lines.map(stripTerminalSequences).join("\n");

before(() => { assert.ok(patchToolExecutionComponent()); assert.ok(new ThinkingManager().installPatch()); });

/** A native Pi tool component, the same class the real transcript uses. */
function nativeTool(id: string, name = "bash", args: Record<string, unknown> = { command: "printf x" }) {
  return new Pi.ToolExecutionComponent(name, id, args, {}, undefined, ui, process.cwd());
}

/** Fake mode: the real chat container plus the seams RunGrouping patches. */
function fakeMode() {
  const chat = new Container();
  const mode: any = {
    chatContainer: chat, pendingTools: new Map(), ui,
    handleEvent: async () => {}, addMessageToChat() {}, renderSessionItems() {},
    addCustomEntryToChat() {}, showStatus() {},
  };
  return { chat, mode };
}

test("prototype: native tool and mock AGY tool share one Run group and update in place", () => {
  const { chat, mode } = fakeMode();
  const grouping = new RunGrouping();
  grouping.capture(mode, { theme: theme(), notify() {} });
  const controller = groupingForMode(mode) as TranscriptGrouping;
  assert.ok(controller, "controller captured on the mode");

  controller.begin();
  const native = nativeTool("tool-native-1");
  chat.addChild(native);
  // Mock AGY tool arrives through the same live entry point the v1 consumer will use later.
  assert.equal(controller.upsertExternalTool({ toolCallId: "agy-req-1:t1", toolName: "bash", status: "in_progress",
    args: { command: "sleep 1" } }), true);
  assert.equal(controller.frames.length, 1, "both tools live in one run");
  assert.equal(controller.frames[0].group.counts.tools, 2);

  // In-place completion: same entry, no second group.
  controller.upsertExternalTool({ toolCallId: "agy-req-1:t1", toolName: "bash", status: "completed", outputText: "done" });
  assert.equal(controller.frames.length, 1);
  assert.equal(controller.frames[0].group.counts.errors, 0);
  controller.upsertExternalTool({ toolCallId: "agy-req-1:t2", toolName: "bash", status: "failed", exitCode: 2, outputText: "boom" });
  assert.equal(controller.frames[0].group.counts.errors, 1, "non-zero exit counts as a failed tool");
  assert.equal(controller.frames[0].group.counts.tools, 3);
  const text = plain(controller.frames[0].group.render(100));
  assert.match(text, /▾ ● 3 tools · /);
  assert.match(text, /1 error/);
  controller.finish();
  grouping.dispose();
});

test("prototype: Ctrl+O cascades to native and AGY tools, and a later tool inherits it", () => {
  const { chat, mode } = fakeMode();
  const grouping = new RunGrouping();
  grouping.capture(mode, { theme: theme(), notify() {} });
  const controller = groupingForMode(mode) as TranscriptGrouping;
  controller.begin();
  const native = nativeTool("tool-native-2");
  chat.addChild(native);
  controller.upsertExternalTool({ toolCallId: "agy-req-2:t1", toolName: "bash", status: "in_progress", args: { command: "x" } });
  const group = controller.frames[0].group;
  assert.equal(group.expanded, true, "live run opens its layer");
  assert.equal((native as any).expanded, false, "tool detail collapsed by default");

  group.setExpanded(true); // Ctrl+O cascade
  assert.equal((native as any).expanded, true);
  const agyTool = group.entries.find((entry) => (entry.component as any).toolCallId === "agy-req-2:t1")!;
  assert.equal((agyTool.component as any).expanded, true, "AGY tool follows Ctrl+O");

  controller.upsertExternalTool({ toolCallId: "agy-req-2:t2", toolName: "bash", status: "in_progress", args: { command: "y" } });
  const late = group.entries.find((entry) => (entry.component as any).toolCallId === "agy-req-2:t2")!;
  assert.equal((late.component as any).expanded, true, "new tool inherits the explicit setting");
  controller.finish();
  grouping.dispose();
});

test("prototype: a tool-only Run closes its layer by parent click but keeps child state", () => {
  const { chat, mode } = fakeMode();
  const grouping = new RunGrouping();
  grouping.capture(mode, { theme: theme(), notify() {} });
  const controller = groupingForMode(mode) as TranscriptGrouping;
  controller.begin();
  const native = nativeTool("tool-native-3");
  chat.addChild(native);
  const group = controller.frames[0].group;
  (native as any).setExpanded(true);
  group.setLayerExpanded(false);
  assert.equal(group.expanded, false);
  assert.equal((native as any).expanded, true, "child state survives the parent close");
  group.setLayerExpanded(true);
  assert.equal((native as any).expanded, true);
  controller.finish();
  grouping.dispose();
});

test("prototype: persisted API records without an acquired v1 claim are left to Native", () => {
  const { chat, mode } = fakeMode();
  const grouping = new RunGrouping();
  grouping.capture(mode, { theme: theme(), notify() {} });
  const controller = groupingForMode(mode) as TranscriptGrouping;
  controller.begin();
  controller.upsertExternalTool({ toolCallId: "agy-req-3:t1", toolName: "bash", status: "in_progress", args: { command: "z" } }, undefined, { requestId: "req-synth-3" });
  controller.upsertExternalTool({ toolCallId: "agy-req-3:t1", toolName: "bash", status: "completed", outputText: "ok" }, undefined, { requestId: "req-synth-3" });
  controller.finish();
  assert.equal(controller.hasMountedRequest("req-synth-3"), true);
  // Persisted entry for the same request arrives later through Pi's custom-entry seam.
  const before = chat.children.length;
  mode.addCustomEntryToChat({ customType: "pi-agy-native-tools", data: {
    toolCalls: [{ id: "agy-req-3:t1", name: "bash", status: "completed", rawArgs: { command: "z" }, outputText: "ok" }],
    ui: { apiVersion: 1, request: { requestId: "req-synth-3", revision: 2, outcome: "completed", phase: "idle", tools: [] } } } });
  assert.equal(chat.children.length, before, "no second visible block is appended");
  assert.equal(controller.frames.length, 1, "no second Run group");

  // A different requestId is NOT suppressed (the old any-live rule would have hidden it).
  mode.addCustomEntryToChat({ customType: "pi-agy-native-tools", data: {
    toolCalls: [{ id: "agy-req-4:t1", name: "bash", status: "completed", rawArgs: { command: "w" }, outputText: "other" }],
    ui: { apiVersion: 1, request: { requestId: "req-synth-4", revision: 1, outcome: "completed", phase: "idle", tools: [] } } } });
  const totalTools = controller.frames.reduce((n, frame) => n + frame.group.counts.tools, 0);
  // Neither entry is mounted by Visor without the API adapter's successful claim.
  assert.equal(totalTools, 1, "both persisted records remain with Native's base renderer");
  grouping.dispose();
});

test("AGY live terminal transition settles status without altering the open layer", () => {
  const { mode } = fakeMode(); const grouping = new RunGrouping();
  grouping.capture(mode, { theme: theme(), notify() {} });
  const controller = groupingForMode(mode) as TranscriptGrouping;
  const running: RequestSnapshot = { requestId: "settle-1", boundaryEntryId: null, revision: 1, outcome: "running", phase: "executing", tools: [
    { toolCallId: "settle-tool", toolName: "bash", order: 0, args: {}, status: "in_progress" },
  ] };
  try {
    controller.begin();
    controller.applyAgyRequest(running);
    const group = controller.frames[0].group;
    assert.equal(group.expanded, true);
    let settled = 0; const original = group.settle.bind(group);
    group.settle = () => { settled++; original(); };
    const final: RequestSnapshot = { ...running, revision: 2, outcome: "completed", phase: "idle", tools: [{ ...running.tools[0], status: "completed" }] };
    controller.applyAgyRequest(final);
    assert.equal(group.expanded, false, "live completion settles and auto-collapses the clean run");
    controller.applyAgyRequest({ ...final, revision: 3 });
    assert.equal(settled, 1, "terminal enrichment must not settle twice");
    controller.clearAgyRequests();
    controller.applyAgyRequest(final);
    assert.equal(settled, 1, "history hydration does not trigger live transition settlement");
  } finally { grouping.dispose(); }
});

test("production RunGrouping consumes API v1 history only after claim and suppresses its base entry", () => {
  const { chat, mode } = fakeMode();
  let fallbackCalls = 0;
  const entry = { type: "custom", id: "entry-api-1", customType: "pi-agy-native-tools", data: {} };
  mode.addCustomEntryToChat = (value: typeof entry) => { fallbackCalls++; chat.addChild(Object.assign(new Text("Native AGY", 0, 0), { entry: value })); };
  mode.addCustomEntryToChat(entry);
  const base = chat.children.at(-1)!;
  const request: RequestSnapshot = { requestId: "req-api-1", boundaryEntryId: "user-api-1", revision: 2, outcome: "completed", phase: "idle", startedAt: 100, tools: [
    { toolCallId: "call-api-1", order: 0, segment: 0, afterContentIndex: -1, toolName: "bash", args: { command: "printf ok" }, status: "completed", outputText: "ok", durationMs: 12 },
  ] };
  const handlers = new Map<string, (payload: unknown) => void>();
  const api: NativeUiApi = { apiVersion: 2, generation: "gen-api-1",
    decodeHistory: () => ({ kind: "supported", request, legacy: false }),
    connect: () => ({ snapshot: { apiVersion: 2, generation: "gen-api-1", sessionKey: "sess-api-1", scopeKey: "scope-api-1", sequence: 1, requests: [request, { ...request, requestId: "req-live", tools: [{ ...request.tools[0], toolCallId: "live-call" }] }] }, claim: () => true, close() {} }),
  };
  const events = {
    on: (name: string, handler: (payload: unknown) => void) => { handlers.set(name, handler); return () => handlers.delete(name); },
    emit: (name: string, payload: unknown) => { if (name === "pi-agy-native:ui-discover:v2") (payload as { accept(api: NativeUiApi): void }).accept(api); },
  };
  mode.sessionManager = { getSessionId: () => "sess-api-1", getBranch: () => [{ type: "message", id: "user-api-1", message: { role: "user" } }, entry] };
  let shutdown!: (event: { reason: string }) => void;
  const pi = { events, on(name: string, handler: typeof shutdown) { if (name === "session_shutdown") shutdown = handler; } } as never;
  const grouping = new RunGrouping();
  grouping.install(pi, {} as any);
  grouping.capture(mode, { theme: theme(), notify() {} });
  const controller = groupingForMode(mode) as TranscriptGrouping;
  assert.equal(controller.frames.reduce((n, f) => n + f.group.counts.tools, 0), 2, "history and runtime requests are both mounted");
  mode.addCustomEntryToChat(entry);
  assert.equal(fallbackCalls, 1, "supported entry replay is suppressed only after claim and mount");
  assert.ok(!chat.children.includes(base));
  assert.equal(controller.frames.reduce((n, f) => n + f.group.counts.tools, 0), 2, "custom-entry replay does not duplicate a Run child");
  mode.addCustomEntryToChat({ id: "entry-live-api-1", customType: "pi-agy-native-tools", data: { ui: { request: { requestId: "req-live" } } } });
  assert.equal(fallbackCalls, 1, "a newly persisted live record is matched by requestId under the active claim");
  assert.equal(controller.frames.reduce((n, f) => n + f.group.counts.tools, 0), 2, "live persistence does not duplicate the Run child");
  grouping.dispose();
  assert.equal(fallbackCalls, 2, "release invokes Native for the suppressed live entry and reuses the original historical base");
  assert.ok(chat.children.includes(base));
  assert.equal(handlers.size, 0, "ready listener removed on dispose");
  shutdown({ reason: "exit" }); // End the synthetic host session; do not retain captures for unrelated tests.
});

for (const claimSucceeds of [true, false]) {
  test(`host ${claimSucceeds ? "commit detaches base rows and rollback restores them flat" : "claim rejection removes prepare mounts without touching base rows"}`, () => {
    const { chat, mode } = fakeMode();
    const visibility: boolean[] = []; const widgets: unknown[] = [];
    mode.ui = { requestRender() {}, setWorkingVisible: (v: boolean) => visibility.push(v), setWidget: (_id: string, value: unknown) => widgets.push(value) };
    const entry = { id: "base-entry", customType: "pi-agy-native-tools", data: {} };
    const nativeBases: Array<Text & { entry: typeof entry }> = [];
    mode.addCustomEntryToChat = function (value: typeof entry) {
      const component = Object.assign(new Text("Native base", 0, 0), { entry: value });
      nativeBases.push(component);
      this.chatContainer.addChild(component);
    };
    mode.addCustomEntryToChat(entry); // Native rendered before Visor discovers the provider.
    const base = nativeBases[0];
    const request: RequestSnapshot = { requestId: "host-request", boundaryEntryId: "host-boundary", revision: 1, outcome: "completed", phase: "idle", tools: [
      { toolCallId: "host-tool", order: 0, segment: 0, afterContentIndex: -1, toolName: "bash", args: {}, status: "completed" },
    ] };
    let closed = 0; let ready!: (payload: unknown) => void;
    let providerAvailable = false;
    const api: NativeUiApi = { apiVersion: 2, generation: "host-generation", decodeHistory: () => ({ kind: "supported", request, legacy: false }),
      connect: () => ({ snapshot: { apiVersion: 2, generation: "host-generation", sessionKey: "host-session", scopeKey: "host-scope", sequence: 1, requests: [request] },
        claim: () => claimSucceeds, close: () => { closed++; } }),
    };
    let shutdown!: (event: { reason: string }) => void;
    const pi = { on(name: string, handler: typeof shutdown) { if (name === "session_shutdown") shutdown = handler; }, events: {
      on: (channel: string, listener: (payload: unknown) => void) => { if (channel === "pi-agy-native:ui-ready:v2") ready = listener; return () => {}; },
      emit: (_channel: string, payload: { accept(api: NativeUiApi): void }) => { if (providerAvailable) payload.accept(api); },
    } };
    mode.sessionManager = { getSessionId: () => "host-session", getBranch: () => [{ type: "message", id: "host-boundary", message: { role: "user" } }, entry] };
    const grouping = new RunGrouping();
    grouping.install(pi as never, {} as never);
    grouping.capture(mode, { theme: theme(), notify() {} });
    try {
      assert.deepEqual(visibility, [], "legacy fallback leaves native visibility untouched");
      visibility.length = 0; // Isolate claim/rollback writes from the explicit legacy enable above.
      providerAvailable = true;
      ready({ apiVersion: 2, generation: "host-generation", sessionKey: "host-session", scopeKey: "host-scope" });
      const controller = groupingForMode(mode)!;
      if (claimSucceeds) {
        assert.equal(chat.children.includes(base), false, "commit removes from chatContainer, not mode.ui");
        assert.deepEqual(visibility, [], "claim never hides the native loader");
        // Leave another native Run as the logical tail: rollback must bypass grouped custom-entry routing.
        controller.boundary(); controller.begin(); chat.addChild(nativeTool("remaining-native"));
        const remaining = controller.frames.find((frame) => frame.group.counts.tools === 1 && frame.group.children.some((c) => (c as any).toolCallId === "remaining-native"))!;
        assert.ok(remaining);
        grouping.dispose();
        assert.equal(nativeBases.length, 1, "rollback reuses the original component without wrapping or rendering it again");
        assert.ok(chat.children.includes(base), "restored base component stays flat even with a native Run tail");
        assert.equal(remaining.group.children.includes(base), false);
        assert.deepEqual(visibility, [], "release does not change Pi visibility");
        assert.equal(widgets.at(-1), undefined, "release clears Visor widget");
      } else {
        assert.equal(controller.frames.length, 0, "prepare mounts are removed even though ownsV1 was never true");
        assert.ok(chat.children.includes(base), "claim rejection preserves existing Native base component");
        assert.equal(nativeBases.length, 1, "no duplicate restoration of untouched base renderer");
        assert.deepEqual(visibility, [], "claim rejection never writes Native Working");
      }
      assert.equal(closed, 1, "failed or released connection is closed");
    } finally { grouping.dispose(); shutdown({ reason: "exit" }); }
  });
}

test("V4 rollback restores multiple base entries in original index order, not decoder order", () => {
  const { chat, mode } = fakeMode();
  const entries = ["a", "b", "c"].map((id) => ({ id, customType: "pi-agy-native-tools", data: {} }));
  mode.addCustomEntryToChat = function (entry: typeof entries[number]) {
    this.chatContainer.addChild(Object.assign(new Text(entry.id, 0, 0), { entry }));
  };
  const gap = new Text("gap", 0, 0);
  mode.addCustomEntryToChat(entries[0]); chat.addChild(gap);
  mode.addCustomEntryToChat(entries[1]); mode.addCustomEntryToChat(entries[2]);
  const api: NativeUiApi = { apiVersion: 2, generation: "ordered-gen",
    decodeHistory: (entry) => ({ kind: "supported", legacy: false, request: {
      requestId: `request-${{ a: 3, b: 2, c: 1 }[entry.id as "a" | "b" | "c"]}`, boundaryEntryId: "ordered-user", revision: 1, outcome: "completed", phase: "idle", tools: [
        { toolCallId: `tool-${entry.id}`, order: 0, segment: 0, afterContentIndex: -1, toolName: "bash", args: {}, status: "completed" },
      ],
    } }),
    connect: () => ({ snapshot: { apiVersion: 2, generation: "ordered-gen", sessionKey: "ordered-session", scopeKey: "ordered-scope", sequence: 0, requests: [] }, claim: () => true, close() {} }),
  };
  // Request IDs sort in reverse branch order, including for adjacent base rows.
  mode.sessionManager = { getSessionId: () => "ordered-session", getBranch: () => [{ type: "message", id: "ordered-user", message: { role: "user" } }, ...entries] };
  let shutdown!: (event: { reason: string }) => void;
  const grouping = new RunGrouping();
  grouping.install({ on(name: string, fn: typeof shutdown) { if (name === "session_shutdown") shutdown = fn; }, events: {
    on: () => () => {}, emit: (_channel: string, payload: { accept(api: NativeUiApi): void }) => payload.accept(api),
  } } as never, {} as never);
  try {
    grouping.capture(mode, { theme: theme(), notify() {} });
    assert.equal(chat.children.filter((c: any) => c.entry).length, 0);
    grouping.dispose();
    assert.deepEqual(chat.children.map((c: any) => c.entry?.id ?? "gap"), ["a", "gap", "b", "c"]);
    assert.equal(chat.children[1], gap, "unconsumed native rows retain their position");
  } finally { grouping.dispose(); shutdown({ reason: "exit" }); }
});

test("prototype: disposing the host unwinds patches, restores the flat transcript and the prototype", () => {
  const { chat, mode } = fakeMode();
  const host = new PiHost();
  const pi = { on() {}, events: { on: () => () => {}, emit() {} }, registerCommand() {} } as never;
  const nativeChildren = [...chat.children];
  host.install(pi);
  host.grouping.capture(mode, { theme: theme(), notify() {} });
  assert.ok(groupingForMode(mode));
  host.dispose();
  assert.equal(groupingForMode(mode), undefined, "mode released");
  assert.deepEqual(chat.children, nativeChildren);
});

test("prototype: PiHost install is idempotent and dispose is safe to call twice", () => {
  const host = new PiHost();
  const pi = { on() {}, events: { on: () => () => {}, emit() {} }, registerCommand() {} } as never;
  host.install(pi);
  host.install(pi);
  host.dispose();
  host.dispose();
});

// Only a successful API v1 claim may suppress a persisted entry; without that handoff Native's renderer owns it.
test("mountedRequests: unclaimed persisted entries are not suppressed by Visor", () => {
  const { chat, mode } = fakeMode();
  const grouping = new RunGrouping();
  grouping.capture(mode, { theme: theme(), notify() {} });
  const controller = groupingForMode(mode) as TranscriptGrouping;
  controller.begin();
  controller.upsertExternalTool({ toolCallId: "agy-req-5:t1", toolName: "bash", status: "completed", args: { command: "q" }, outputText: "ok" }, undefined, { requestId: "req-synth-5" });
  controller.finish();
  const entry = { customType: "pi-agy-native-tools", data: {
    toolCalls: [{ id: "agy-req-5:t1", name: "bash", status: "completed", rawArgs: { command: "q" }, outputText: "ok" }],
    ui: { apiVersion: 1, request: { requestId: "req-synth-5", revision: 2, outcome: "completed", phase: "idle", tools: [] } } } };
  const before = controller.frames.reduce((n, f) => n + f.group.counts.tools, 0);
  mode.addCustomEntryToChat(entry);
  assert.equal(controller.hasMountedRequest("req-synth-5"), true, "without a v1 claim the marker is not used for suppression");
  assert.equal(controller.frames.reduce((n, f) => n + f.group.counts.tools, 0), before, "Native's base renderer remains the fallback");
  mode.addCustomEntryToChat(entry);
  assert.equal(controller.frames.reduce((n, f) => n + f.group.counts.tools, 0), before, "Visor does not mount an unclaimed persisted duplicate");
  grouping.dispose();
});

test("mountedRequests: reset (session rebuild) clears every mounted marker", () => {
  const { chat, mode } = fakeMode();
  const grouping = new RunGrouping();
  grouping.capture(mode, { theme: theme(), notify() {} });
  const controller = groupingForMode(mode) as TranscriptGrouping;
  controller.begin();
  controller.upsertExternalTool({ toolCallId: "agy-req-6:t1", toolName: "bash", status: "in_progress", args: { command: "r" } }, undefined, { requestId: "req-synth-6" });
  assert.equal(controller.hasMountedRequest("req-synth-6"), true);
  // Real Pi rebuilds as clear() then render (rebuildChatFromMessages clears the chat container first).
  chat.clear();
  assert.equal(controller.hasMountedRequest("req-synth-6"), false, "rebuild clears markers from the previous scope");
  grouping.dispose();
});

// Stage V2 / implementation-plan §3.4: a Run's own task board appears on its row 2 as `tasks X/Y`, from the
// results of its task tools; a deleted task is not counted; a result from another Run never leaks in.
test("tasks: the Run's own TaskCreate/TaskUpdate result shows as tasks X/Y on row 2, latest board wins", () => {
  const { chat, mode } = fakeMode();
  const grouping = new RunGrouping();
  grouping.capture(mode, { theme: theme(), notify() {} });
  const controller = groupingForMode(mode) as TranscriptGrouping;
  controller.begin();
  const taskCall = new Pi.ToolExecutionComponent("TaskCreate", "task-1", { subject: "a" }, {}, undefined, ui, process.cwd());
  chat.addChild(taskCall);
  const group = controller.frames[0].group;
  const resultMsg = (board: unknown[]) => ({ role: "toolResult", toolCallId: "task-1", toolName: "TaskCreate", timestamp: 2000, details: { tasks: board } });
  controller.beforeMessage(resultMsg([{ status: "completed" }, { status: "pending" }, { status: "deleted" }]) as never);
  assert.deepEqual(group.tasksForTest(), { done: 1, total: 2 }, "a deleted task is not counted");
  controller.beforeMessage(resultMsg([{ status: "completed" }, { status: "completed" }, { status: "pending" }]) as never);
  assert.deepEqual(group.tasksForTest(), { done: 2, total: 3 }, "the latest board replaces the previous one");
  const header = plain(group.render(100)).split("\n")[0];
  assert.match(header, /tasks 2\/3/);
  controller.finish();
  grouping.dispose();
});
