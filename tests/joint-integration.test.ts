/** Stage V5 protocol integration. Loads BOTH real extension entry functions.
 * Only host API/ACP transport are simulated; this is NOT real Pi TUI acceptance.
 * Cross-package executable imports belong exclusively in this file.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Pi from "@earendil-works/pi-coding-agent";
import { runAgentLoop } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxText, fauxThinking, registerFauxProvider, streamSimple } from "@earendil-works/pi-ai/compat";
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import { Container, Text, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import visorEntry from "../index.js";
import { groupingForMode } from "../src/run-integration.js";
import type { TranscriptGrouping } from "../src/run-integration.js";
import { formatTime } from "../src/format.js";
import type { NativeUiApi, PresentationConnection, RequestEvent, CloseReason } from "../src/agy-adapter.js";

// Dynamic URL keeps producer implementation out of Visor's production module graph/typecheck tree.
const nativeEntryUrl = new URL("../../pi-agy-native/index.ts", import.meta.url).href;
const { default: nativeEntry, PROVIDER_ID, TOOLS_ENTRY } = await import(nativeEntryUrl);
const sdkBase = import.meta.resolve("@earendil-works/pi-coding-agent");
const { InteractiveMode } = await import(new URL("./modes/interactive/interactive-mode.js", sdkBase).href);
const { CustomEntryComponent } = await import(new URL("./modes/interactive/components/custom-entry.js", sdkBase).href);
const baseUiFactory = InteractiveMode.prototype.createExtensionUIContext;
Pi.initTheme("dark");
const READY = "pi-agy-native:ui-ready:v2", DISCOVER = "pi-agy-native:ui-discover:v2", LEGACY = "pi-visor:external-tool";
type Owner = "native" | "visor";
type Any = any; // Narrowly confined to the simulated private-host/ACP boundary.
type Behavior = (listener: Any) => Promise<Any>;
interface ConnectionTrace {
  connection?: PresentationConnection; snapshot?: PresentationConnection["snapshot"];
  events: RequestEvent[]; closes: CloseReason[]; claims: boolean[]; closed: number;
  deliver(event: RequestEvent): void;
}
const completion = { stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: 1 } };
const turn = (listener: Any, id = "tool-synth-joint") => {
  listener.onUpdate({ sessionUpdate: "tool_call", toolCallId: id, title: "run_command printf synthetic", kind: "execute", status: "in_progress", rawInput: { CommandLine: "printf synthetic" } });
};
const finishTool = (listener: Any, id = "tool-synth-joint", output = "synthetic done") => {
  listener.onUpdate({ sessionUpdate: "tool_call_update", toolCallId: id, status: "completed", content: [{ type: "content", content: { type: "text", text: `${output}\nExit code: 0` } }] });
};
const deferred = <T = void>() => { let resolve!: (value: T) => void; const promise = new Promise<T>((r) => { resolve = r; }); return { promise, resolve }; };

async function harness() {
  const root = await mkdtemp(join(tmpdir(), "visor-native-joint-"));
  for (const dir of ["cache", "home", "repo"]) await mkdir(join(root, dir));
  const handlers = new Map<string, Array<{ owner: Owner; fn: Any }>>();
  const listeners = new Map<string, Array<{ owner: Owner; fn: Any }>>();
  const providers = new Map<string, Any>(), commands = new Map<string, Any>(), renderers = new Map<string, Any>();
  const connections: ConnectionTrace[] = [], notices: Any[] = [], legacy: Any[] = [], notifications: Any[] = [];
  const working: Array<string | undefined> = [], widgets: Array<Any> = [], visibility: boolean[] = [];
  const behavior: Behavior[] = [];
  let currentWorking: string | undefined;
  const visorWorking: Array<string | undefined> = [];
  const writeWidget = (_key: string, content: Any) => { widgets.push(content); };
  let branch: Any[] = [], sessionKey = "sess-synth-joint", model: Any = { provider: "anthropic", id: "synth-base" }, thinking = "medium";
  let nativeApi: NativeUiApi | undefined;
  let fault: "connect" | "claim" | undefined;
  let snapshotRequests: RequestEvent["request"][] = [];
  let hideV1 = false;
  let nativeLoaded = false, visorLoaded = false, counter = 0;
  const chat = new Container();
  const mode: Any = {
    chatContainer: chat, pendingTools: new Map(), outputPad: 1,
    async handleEvent(event: Any) {
      if (event.type === "message_start" && event.message?.role === "assistant") {
        this.streamingComponent = new Pi.AssistantMessageComponent(undefined, false, undefined, undefined, this.outputPad);
        this.chatContainer.addChild(this.streamingComponent);
        this.streamingComponent.updateContent(event.message, true);
      }
      if (event.type === "message_update" && this.streamingComponent) this.streamingComponent.updateContent(event.message, true);
      if (event.type === "message_end" && event.message?.role === "assistant" && this.streamingComponent) {
        this.streamingComponent.updateContent(event.message, false);
        for (const block of event.message.content ?? []) if (block.type === "toolCall") {
          const tool = new Pi.ToolExecutionComponent(block.name, block.id, block.arguments ?? {}, {}, undefined, this.ui, process.cwd());
          this.pendingTools.set(block.id, tool); this.chatContainer.addChild(tool);
        }
        this.streamingComponent = undefined;
      }
      if (event.type === "tool_execution_end") {
        this.pendingTools.get(event.toolCallId)?.updateResult(event.result, false);
      }
    },
    addMessageToChat(message: Any) {
      if (message.role === "user") this.chatContainer.addChild(new Pi.UserMessageComponent(message.content, undefined, this.outputPad));
      else if (message.role === "assistant") this.chatContainer.addChild(new Pi.AssistantMessageComponent(message, false, undefined, undefined, this.outputPad));
    },
    addCustomEntryToChat(entry: Any) { const renderer = renderers.get(entry.customType); if (renderer) this.chatContainer.addChild(new CustomEntryComponent(entry, renderer, this.outputPad)); },
    renderSessionItems() { if (!this.clearOutsideRender) this.chatContainer.clear(); this.renderBranch(); },
    renderBranch() {
      for (const entry of branch) {
        if (entry.type === "custom") this.addCustomEntryToChat(entry);
        else if (entry.type === "message") this.addMessageToChat(entry.message);
      }
    },
    updateThinkingBlockVisibility: InteractiveMode.prototype.updateThinkingBlockVisibility,
    showStatus() {}, showExtensionNotify: (message: string, level: string) => notifications.push({ message, level }),
    setExtensionStatus() {}, setExtensionFooter() {}, setHiddenThinkingLabel() {},
    setWorkingVisible: (value: boolean) => visibility.push(value), setWorkingIndicator() {},
    setExtensionWidget: writeWidget,
  };
  Object.defineProperty(mode, "workingMessage", { configurable: true, get: () => currentWorking, set: (value) => { currentWorking = value; visorWorking.push(value); } });
  // Invoke the real Pi UI-context factory (and Visor's real prototype capture wrapper), not a direct capture hook.
  let extensionUi = baseUiFactory.call(mode);
  mode.ui = {
    theme: extensionUi.theme, requestRender() {}, notify: mode.showExtensionNotify,
    setWorkingVisible: mode.setWorkingVisible,
    setWidget: writeWidget,
  };
  const models = () => [{ provider: "anthropic", id: "synth-base" }, ...[...providers].flatMap(([provider, cfg]) => cfg.models.map((m: Any) => ({ ...m, provider })))];
  const sessionManager = { getSessionId: () => sessionKey, getBranch: () => branch, getCwd: () => join(root, "repo"), getSessionName: () => undefined };
  mode.sessionManager = sessionManager;
  const ctx: Any = {
    cwd: join(root, "repo"), hasUI: true, mode: "tui", ui: extensionUi, sessionManager,
    get model() { return model; }, get thinkingLevel() { return thinking; },
    modelRegistry: { find: (p: string, id: string) => models().find((m) => m.provider === p && m.id === id), getAll: models, getAvailable: models },
    getContextUsage: () => ({ tokens: 0, contextWindow: 1_048_576, percent: 0 }),
  };
  const nativeCtx = Object.create(ctx, { ui: { get: () => ({ ...extensionUi, setWorkingMessage: (value: string | undefined) => { currentWorking = value; working.push(value); } }) } });
  const emit = async (name: string, event: Any = {}, owner?: Owner) => {
    for (const handler of [...(handlers.get(name) ?? [])]) if (!owner || handler.owner === owner) await handler.fn({ type: name, ...event }, handler.owner === "native" ? nativeCtx : ctx);
  };
  const busEmit = (owner: Owner | "probe", channel: string, payload: Any) => {
    // Compatibility fault: hide only v1 discovery/ready, retaining the real producer's legacy behavior.
    if (hideV1 && (channel === READY || channel === DISCOVER)) return;
    if (channel === READY) notices.push(payload);
    if (channel === LEGACY) legacy.push(payload);
    const message = channel === DISCOVER ? { ...payload, accept(api: NativeUiApi) {
      nativeApi = api;
      if (owner !== "visor") { payload.accept(api); return; }
      payload.accept({ ...api, connect(options: Parameters<NativeUiApi["connect"]>[0]) {
        const record: ConnectionTrace = { events: [], closes: [], claims: [], closed: 0, deliver: options.onRequest };
        connections.push(record);
        if (fault === "connect") return undefined;
        const connection = api.connect({ ...options,
          onRequest(event) { record.events.push(event); options.onRequest(event); },
          onClose(reason) { record.closes.push(reason); options.onClose(reason); },
        });
        if (!connection) return undefined;
        record.snapshot = { ...connection.snapshot, requests: [...connection.snapshot.requests, ...snapshotRequests] };
        record.connection = { snapshot: record.snapshot,
          claim() { const accepted = fault === "claim" ? false : connection.claim(); record.claims.push(accepted); return accepted; },
          close() { record.closed++; connection.close(); },
        };
        return record.connection;
      } });
    } } : payload;
    for (const listener of [...(listeners.get(channel) ?? [])]) listener.fn(message);
  };
  const endpoint = (owner: Owner): Any => ({
    events: {
      emit: (channel: string, payload: Any) => busEmit(owner, channel, payload),
      on(channel: string, fn: Any) { const list = listeners.get(channel) ?? []; const item = { owner, fn }; list.push(item); listeners.set(channel, list); return () => { const at = list.indexOf(item); if (at >= 0) list.splice(at, 1); }; },
    },
    on(name: string, fn: Any) { const list = handlers.get(name) ?? []; list.push({ owner, fn }); handlers.set(name, list); },
    registerProvider: (id: string, cfg: Any) => providers.set(id, cfg), unregisterProvider: (id: string) => providers.delete(id),
    registerCommand: (name: string, spec: Any) => commands.set(name, spec), registerEntryRenderer: (name: string, fn: Any) => renderers.set(name, fn),
    appendEntry(customType: string, data: Any) { const entry = { type: "custom", id: `entry-synth-joint-${++counter}`, customType, data }; branch.push(entry); mode.addCustomEntryToChat(entry); },
    async setModel(next: Any) { model = next; await emit("model_select", { model }); }, setThinkingLevel: (level: string) => { thinking = level; },
    getSessionName: () => undefined, setSessionName() {}, getSettings: () => ({ hideThinkingBlock: true, defaultProvider: "anthropic", defaultModel: "synth-base" }),
  });
  let alive = false, listener: Any;
  const client = {
    get alive() { return alive; }, onExit: () => () => {}, start: async () => { alive = true; }, stop: () => { alive = false; },
    newSession: async () => ({ sessionId: "acp-synth-joint", configOptions: [{ id: "model", category: "model", currentValue: "gemini-4-argon", options: [{ value: "gemini-4-argon", name: "Gemini 4 Argon" }] }] }),
    setSessionListener: (_sid: string, next: Any) => { listener = next; }, setConfigOption: async () => {},
    prompt: async () => { const current = behavior.shift(); assert.ok(current, "every fake ACP prompt needs an explicit script"); return current(listener); },
    cancel: async () => {}, closeSession: async () => {},
  };
  const detach = (owner: Owner) => {
    for (const [name, list] of handlers) handlers.set(name, list.filter((item) => item.owner !== owner));
    for (const [name, list] of listeners) listeners.set(name, list.filter((item) => item.owner !== owner));
  };
  return {
    mode, ctx, chat, connections, notices, legacy, notifications, working, visorWorking, widgets, visibility, providers, renderers,
    get branch() { return branch; }, get api() { assert.ok(nativeApi); return nativeApi; },
    get controller() { const controller = groupingForMode(mode) as TranscriptGrouping | undefined; assert.ok(controller, "real entry must capture the host mode"); return controller; },
    setFault(value: typeof fault) { fault = value; },
    setSnapshotRequests(requests: typeof snapshotRequests) { snapshotRequests = requests; },
    hideV1Channels() { hideV1 = true; },
    async visor(action: "open" | "close" | "toggle") { await commands.get("visor").handler(action, ctx); },
    async selectPi() { await endpoint("visor").setModel({ id: "synth-base", api: "synth", provider: "anthropic" }); },
    async selectAgy() { await endpoint("native").setModel({ id: "gemini-4-argon", provider: PROVIDER_ID, api: "agy-native" }); },
    async loadNative() {
      nativeEntry(endpoint("native"), { cacheDir: join(root, "cache"), userHome: join(root, "home"), resolveBinary: () => "/synthetic/agy", readVersion: async () => "2.0.0", runCommand: async () => ({ code: 0, stdout: "{}", stderr: "" }), createClient: () => client });
      nativeLoaded = true;
      await emit("session_start", { reason: "startup" }, "native");
      await commands.get("agy").handler("on", nativeCtx);
      busEmit("probe", DISCOVER, { apiVersion: 2, accept() {} });
    },
    async loadVisor() {
      visorEntry(endpoint("visor")); visorLoaded = true;
      extensionUi = InteractiveMode.prototype.createExtensionUIContext.call(mode); ctx.ui = extensionUi;
    },
    async unload(owner: Owner, reason = "reload") { await emit("session_shutdown", { reason }, owner); detach(owner); if (owner === "native") nativeLoaded = false; else visorLoaded = false; },
    async emit(name: string, event: Any = {}, owner?: Owner) { await emit(name, event, owner); },
    async dispatch(name: string, event: Any = {}) {
      if (name === "message_start" && event.message?.role === "user") {
        const user = branch.findLast((e) => e.type === "message" && e.message?.role === "user");
        if (user) user.message = event.message;
      }
      await emit(name, event);
      await mode.handleEvent({ type: name, ...event });
      // Host notifications precede canonical message persistence (Pi 1.5.2 AgentSession).
      if (name === "message_end" && event.message) branch.push({ type: "message", id: `message-synth-${++counter}`, message: event.message });
    },
    workingText() { return currentWorking ?? ""; },
    user(id = `user-synth-${++counter}`, timestamp = Date.now()) {
      const entry = { type: "message", id, message: { role: "user", content: "synthetic request", timestamp } };
      branch.push(entry); mode.addMessageToChat(entry.message); return id;
    },
    setBranch(next: Any[], key = sessionKey) { branch = next; sessionKey = key; },
    append(entry: Any) { branch.push(entry); mode.addCustomEntryToChat(entry); },
    discover() { busEmit("probe", DISCOVER, { apiVersion: 2, accept() {} }); return nativeApi!; },
    async run(script: Behavior = async (next) => { turn(next); finishTool(next); return completion; }, options: { forward?: boolean; allowError?: boolean } = {}) {
      behavior.push(script);
      const selectedModel = { id: "gemini-4-argon", provider: PROVIDER_ID, api: "agy-native" };
      await endpoint("native").setModel(selectedModel);
      const stream = providers.get(PROVIDER_ID).streamSimple(selectedModel, { messages: [{ role: "user", content: "synthetic request" }] }, {});
      const events: Any[] = [];
      for await (const event of stream) {
        events.push(event);
        if (options.forward) {
          let routed: Any;
          if (event.type === "start") routed = { type: "message_start", message: event.partial };
          else if (event.type === "done") routed = { type: "message_end", message: event.message };
          else if (event.type === "error") routed = { type: "message_end", message: event.error };
          else if (event.partial) routed = { type: "message_update", message: event.partial, assistantMessageEvent: event };
          if (routed) {
            await emit(routed.type, routed); await mode.handleEvent(routed);
            if (routed.type === "message_end") branch.push({ type: "message", id: `message-synth-${++counter}`, message: routed.message });
          }
        }
      }
      const err = events.find((event) => event.type === "error")?.error?.errorMessage;
      assert.ok(events.some((event) => event.type === "done" || (options.allowError && event.type === "error")), `provider did not finish: ${events.map((event) => event.type)}${err ? ` (${err})` : ""}`);
      return events;
    },
    bases() {
      const found: Any[] = [];
      const visit = (component: Any) => { if (component.entry?.customType === TOOLS_ENTRY) found.push(component); else for (const child of component.children ?? []) visit(child); };
      visit(chat); return found;
    },
    text(width = 80) { return chat.render(width).map(stripTerminalSequences).join("\n"); },
    async cleanup() {
      if (visorLoaded) await emit("session_shutdown", { reason: "exit" }, "visor");
      if (nativeLoaded) await emit("session_shutdown", { reason: "exit" }, "native");
      detach("visor"); detach("native"); await rm(root, { recursive: true, force: true });
    },
  };
}

for (const order of [["native", "visor"], ["visor", "native"]] as const) {
  test(`joint §5.2 loading order ${order.join(" → ")}: real entries discover/connect/claim`, async () => {
    const h = await harness();
    try {
      for (const owner of order) { if (owner === "native") await h.loadNative(); else await h.loadVisor(); }
      assert.ok(h.connections.some((record) => record.claims.includes(true)));
      assert.deepEqual(h.visibility, [], "claim leaves the native loader visible");
      h.user(); await h.run();
      assert.equal(h.controller.frames.length, 1);
      assert.equal(h.controller.frames[0].group.counts.tools, 1);
      assert.equal(h.bases().length, 0);
      assert.equal(h.branch.filter((entry) => entry.customType === TOOLS_ENTRY).length, 1);
      assert.match(h.text(), /[▸▾] ● 1 tool/);
    } finally { await h.cleanup(); }
  });
}

test("joint shared fixtures: actual producer API decodes all six fixture histories exactly", async () => {
  const h = await harness();
  try {
    await h.loadNative(); await h.loadVisor();
    const dir = new URL("../../pi-agy-native/tests/fixtures/ui-api-v2/", import.meta.url);
    const files = (await readdir(dir)).filter((file) => file.endsWith(".json"));
    assert.equal(files.length, 6);
    for (const file of files) {
      const fixture = JSON.parse(await readFile(new URL(file, dir), "utf8"));
      const decoded = fixture.history.map((entry: Any) => h.api.decodeHistory(entry));
      // Compare JSON wire shape, not optional in-memory properties set to undefined.
      assert.deepEqual(JSON.parse(JSON.stringify(decoded)), fixture.expectedHistory, file);
    }
  } finally { await h.cleanup(); }
});

for (const owner of ["native", "visor"] as const) {
  test(`joint §5.2 independent ${owner} reload: real entry teardown, base restoration and snapshot/history reacquisition`, async () => {
    const h = await harness();
    try {
      await h.loadNative(); await h.loadVisor();
      h.user(); await h.run();
      const old = h.connections.at(-1)!;
      const generation = old.snapshot!.generation;
      await h.unload(owner);
      assert.equal(h.bases().length, 1, "supported persisted history returns to the actual base renderer before reload");
      if (owner === "native") {
        assert.deepEqual(old.closes, ["provider_reload"]);
        await h.loadNative();
        assert.notEqual(h.connections.at(-1)!.snapshot!.generation, generation);
      } else {
        assert.equal(old.closed, 1);
        const restoredWorking = h.working.length;
        assert.ok(restoredWorking > 0, "Native immediately resumes its base Working sink on holder release");
        await h.loadVisor();
      }
      assert.equal(h.bases().length, 0);
      assert.ok(h.connections.at(-1)!.claims.includes(true));
      assert.equal(h.controller.frames.length, 1);
      assert.equal(h.controller.frames[0].group.counts.tools, 1);
      assert.match(h.text(), /[▸▾] ● 1 tool/);
    } finally { await h.cleanup(); }
  });
}

test("joint §5.2 live → terminal → history: one stable tool component and no visible base duplicate", async () => {
  const h = await harness();
  try {
    await h.loadNative(); await h.loadVisor(); h.user();
    let liveComponent: Any;
    await h.run(async (listener) => {
      turn(listener);
      assert.equal(h.controller.frames.length, 1);
      liveComponent = h.controller.frames[0].group.entries.find((entry) => entry.kind === "tool")!.component;
      assert.equal(h.controller.frames[0].group.counts.tools, 1);
      assert.equal(h.bases().length, 0);
      finishTool(listener);
      return completion;
    });
    const group = h.controller.frames[0].group;
    assert.equal(group.entries.find((entry) => entry.kind === "tool")!.component, liveComponent);
    assert.equal(group.counts.tools, 1);
    const persisted = h.branch.filter((entry) => entry.customType === TOOLS_ENTRY);
    assert.equal(persisted.length, 1);
    assert.equal(h.api.decodeHistory(persisted[0]).kind, "supported");
    assert.equal(h.bases().length, 0);
    // An explicit history rebuild takes its data from getBranch(), not a second tool stream.
    h.mode.renderSessionItems(h.branch.filter((entry) => entry.type === "message").map((entry) => entry.message));
    await h.emit("session_tree");
    assert.equal(h.controller.frames.length, 1);
    assert.equal(h.controller.frames[0].group.counts.tools, 1);
    assert.equal(h.bases().length, 0);
    assert.equal(h.controller.frames[0].group.expanded, false, "rebuilt history defaults collapsed");
  } finally { await h.cleanup(); }
});

test("joint §5.2 Working sole writer and A/B competition: non-holder close or callback failure cannot release Visor A", async () => {
  const h = await harness();
  try {
    await h.loadNative(); await h.loadVisor();
    const a = h.connections.at(-1)!.connection!;
    const b = h.api.connect({ sessionKey: h.ctx.sessionManager.getSessionId(), onRequest() {}, onClose() {} })!;
    assert.equal(b.claim(), false);
    h.working.length = 0; b.close();
    assert.equal(h.working.length, 0, "B close must not restore Native Working");
    assert.equal(a.claim(), true);
    let brokenCalls = 0;
    const broken = h.api.connect({ sessionKey: h.ctx.sessionManager.getSessionId(), onRequest() { brokenCalls++; throw new Error("synthetic consumer B callback failure"); }, onClose() {} })!;
    assert.equal(broken.claim(), false);
    h.widgets.length = 0; h.legacy.length = 0; h.user();
    await h.emit("agent_start");
    await h.run();
    await h.emit("agent_settled");
    assert.equal(brokenCalls, 1, "throwing B is removed after the first callback, without further consumer callbacks");
    assert.equal(broken.claim(), false, "failed B is permanently closed");
    assert.equal(a.claim(), true);
    assert.equal(h.working.length, 0, "Native writes neither phase labels nor clears while Visor A owns Working");
    assert.equal(h.legacy.length, 0, "Native legacy broadcast pauses throughout the claim");
    assert.ok(h.visorWorking.some((value) => typeof value === "string" && value.startsWith("Waiting")), "real Visor status sink is active");
    assert.equal(h.widgets.length, 0, "Visor installs no auxiliary status widget");
    await h.unload("visor");
    assert.ok(h.working.length > 0, "releasing A immediately restores Native's base Working");
    h.working.length = 0; h.user(); await h.run();
    assert.ok(h.working.some((value) => typeof value === "string" && value.length > 0));
    assert.ok(h.legacy.length > 0, "legacy broadcast also resumes after A release");
  } finally { await h.cleanup(); }
});

for (const failure of ["connect", "claim", "mount"] as const) {
  test(`joint §5.2 ${failure} failure: no prepare residue, base renderer retained, connection closed and v1 consumption stopped`, async () => {
    const h = await harness();
    try {
      await h.loadNative();
      const fixture = JSON.parse(await readFile(new URL("../../pi-agy-native/tests/fixtures/ui-api-v2/success.json", import.meta.url), "utf8"));
      h.user(fixture.history[0].data.ui.request.boundaryEntryId);
      h.append({ ...fixture.history[0], type: "custom" });
      assert.equal(h.bases().length, 1);
      if (failure === "mount") h.mode.getRegisteredToolDefinition = () => { throw new Error("synthetic host mount failure"); };
      else h.setFault(failure);
      await h.loadVisor();
      assert.equal(h.controller.frames.length, 0, "failed handoff leaves no prepared AGY mounts");
      assert.equal(h.bases().length, 1);
      const record = h.connections.at(-1)!;
      if (failure !== "connect") assert.equal(record.closed, 1);
      const received = record.events.length;
      const writesBefore = h.visorWorking.length;
      h.user(); await h.run();
      assert.equal(record.events.length, received, "closed/rejected connection receives no further provider updates");
      assert.equal(h.controller.frames.length, 0);
      assert.equal(h.bases().length, 2, "new persisted tool also uses Native base renderer");
      assert.equal(h.visorWorking.length, writesBefore, "Visor does not write AGY Working without claim");
      assert.ok(h.working.some((value) => typeof value === "string"), "Native retains Working ownership");
    } finally { await h.cleanup(); }
  });
}

for (const boundary of ["new", "resume", "tree", "compact"] as const) {
  test(`joint §5.2 ${boundary}: scope/session/branch isolation, stale events and old connection close cannot disturb the new owner`, async () => {
    const h = await harness();
    try {
      await h.loadNative(); await h.loadVisor(); h.user("user-synth-old"); await h.run();
      const old = h.connections.at(-1)!;
      const late = structuredClone(old.events.at(-1)!);
      const persisted = structuredClone(h.branch.find((entry) => entry.customType === TOOLS_ENTRY));
      persisted.id = "entry-synth-current-branch";
      persisted.data.ui.request.requestId = "req-synth-current-branch";
      persisted.data.ui.request.boundaryEntryId = "user-synth-current";
      persisted.data.ui.request.tools[0].toolCallId = "tool-synth-current-branch";
      const currentBranch = [{ type: "message", id: "user-synth-current", message: { role: "user", content: "synthetic current branch", timestamp: Date.now() } }, persisted];
      h.setBranch(currentBranch, boundary === "new" || boundary === "resume" ? `sess-synth-${boundary}` : h.ctx.sessionManager.getSessionId());
      // Host branch rebuild uses the current branch, followed by the actual lifecycle hook.
      h.mode.renderSessionItems(currentBranch.filter((entry) => entry.type === "message").map((entry) => entry.message));
      if (boundary === "tree" || boundary === "compact") await h.emit(`session_${boundary}`);
      else await h.emit("session_start", { reason: boundary });
      const current = h.connections.at(-1)!;
      assert.ok(current.claims.includes(true));
      assert.notEqual(current.snapshot!.scopeKey, old.snapshot!.scopeKey);
      assert.equal(current.snapshot!.sessionKey, h.ctx.sessionManager.getSessionId());
      assert.ok(old.closes.includes("scope_changed") || old.closed > 0);
      assert.equal(h.controller.frames.length, 1, "only current getBranch() history is mounted");
      assert.equal(h.controller.frames[0].group.counts.tools, 1);
      assert.equal(h.controller.frames[0].group.expanded, false);
      assert.equal(h.bases().length, 0);
      const before = h.text();
      late.sequence += 100_000; late.request.revision += 100_000;
      late.request.tools[0].outputText = "synthetic stale update must not appear";
      old.deliver(late);
      assert.equal(h.text(), before);
      // The same old-generation/session event cannot enter even if its scope is forged to the current scope.
      if (boundary === "new" || boundary === "resume") {
        old.deliver({ ...late, scopeKey: current.snapshot!.scopeKey });
        assert.equal(h.text(), before);
      }
      h.working.length = 0; old.connection!.close();
      assert.equal(h.working.length, 0, "stale scope close never revives Native Working");
      assert.equal(current.connection!.claim(), true);
    } finally { await h.cleanup(); }
  });
}

test("joint §5.2 steer: late old-request completion updates the old Run after a new user boundary", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 1_700_000_200_000 });
  const h = await harness();
  const entered = deferred(), release = deferred();
  let oldRun: Promise<Any> | undefined;
  try {
    await h.loadNative(); await h.loadVisor(); h.user("user-synth-steer-old"); await h.dispatch("agent_start");
    oldRun = h.run(async (listener) => { turn(listener, "tool-synth-steer-old"); entered.resolve(); await release.promise; finishTool(listener, "tool-synth-steer-old", "old synthetic completion"); return completion; });
    await entered.promise;
    const oldFrame = h.controller.frames[0], oldGroup = oldFrame.group;
    t.mock.timers.tick(3_000);
    h.user("user-synth-steer-new"); await h.dispatch("agent_start");
    const oldDuration = oldGroup.model.durationMs;
    assert.equal(oldDuration, 3_000);
    t.mock.timers.tick(7_000);
    await h.run(async (listener) => { turn(listener, "tool-synth-steer-new"); finishTool(listener, "tool-synth-steer-new", "new synthetic completion"); return completion; });
    assert.equal(h.controller.frames.length, 2);
    const newFrame = h.controller.frames[1], newGroup = newFrame.group;
    assert.notEqual(newFrame.firstClockStart, oldFrame.firstClockStart);
    const newStart = newFrame.firstClockStart;
    t.mock.timers.tick(5_000);
    release.resolve(); await oldRun;
    assert.equal(oldGroup.model.durationMs, oldDuration, "late completion does not backfill old elapsed time");
    assert.equal(newFrame.firstClockStart, newStart, "old snapshot never changes the new Run start");
    assert.equal(h.controller.frames.length, 2);
    assert.equal(h.controller.frames[0].group, oldGroup);
    assert.equal(h.controller.frames[1].group, newGroup);
    for (const [group, ownText, otherText] of [[oldGroup, "old synthetic completion", "new synthetic completion"], [newGroup, "new synthetic completion", "old synthetic completion"]] as const) {
      group.setExpanded(true);
      const text = group.render(100).map(stripTerminalSequences).join("\n");
      assert.equal(group.counts.tools, 1);
      assert.ok(text.includes(ownText), `expected ${ownText}:\n${text}`); assert.ok(!text.includes(otherText));
    }
    const entries = h.branch.filter((entry) => entry.customType === TOOLS_ENTRY);
    assert.deepEqual(entries.map((entry) => entry.data.ui.request.boundaryEntryId).sort(), ["user-synth-steer-new", "user-synth-steer-old"]);
    assert.equal(h.bases().length, 0);
  } finally { release.resolve(); if (oldRun) await oldRun; await h.cleanup(); }
});

test("joint §5.2 downgrade: new Visor + legacy-only Native surface groups legacy tools and leaves Native Working ownership", async () => {
  const h = await harness();
  try {
    h.hideV1Channels(); await h.loadNative(); await h.loadVisor();
    h.user(); await h.mode.handleEvent({ type: "agent_start" });
    h.working.length = 0;
    await h.run();
    assert.equal(h.connections.length, 0);
    assert.ok(h.legacy.length > 0);
    assert.equal(h.controller.frames.length, 1);
    assert.equal(h.controller.frames[0].group.counts.tools, 1);
    assert.ok(h.working.some((value) => typeof value === "string"));
    assert.equal(h.bases().length, 1, "without v1 claim persisted entries remain with Native");
  } finally { await h.cleanup(); }
});

test("joint §5.2 downgrade: new Native without a v1 consumer keeps legacy stream, Working and base renderer", async () => {
  const h = await harness();
  try {
    await h.loadNative(); h.user(); h.working.length = 0;
    await h.run();
    assert.equal(h.connections.length, 0);
    assert.ok(h.legacy.length > 0, "legacy consumer receives the real producer's legacy channel");
    assert.ok(h.working.some((value) => typeof value === "string"));
    assert.equal(h.bases().length, 1);
  } finally { await h.cleanup(); }
});

test("joint §5.2 unknown-version/malformed history stays Native-rendered with one actionable version warning", async () => {
  const h = await harness();
  try {
    await h.loadNative();
    const legacyFixture = JSON.parse(await readFile(new URL("../../pi-agy-native/tests/fixtures/ui-api-v2/legacy-history.json", import.meta.url), "utf8"));
    const legacyData = legacyFixture.history[0].data;
    const unknown = { type: "custom", id: "entry-synth-future", customType: TOOLS_ENTRY, data: { ...legacyData, ui: { apiVersion: 3, request: {} } } };
    const malformed = { type: "custom", id: "entry-synth-malformed", customType: TOOLS_ENTRY, data: { ...legacyData, ui: { apiVersion: 2, request: {} } } };
    h.append(unknown); h.append(malformed);
    assert.deepEqual(h.api.decodeHistory(unknown), { kind: "unsupported", reason: "version" });
    assert.deepEqual(h.api.decodeHistory(malformed), { kind: "unsupported", reason: "malformed" });
    await h.loadVisor(); await h.emit("session_tree"); await h.emit("session_tree");
    assert.equal(h.controller.frames.length, 0, h.text());
    assert.equal(h.bases().length, 2);
    const warnings = h.notifications.filter(({ message }) => /newer UI API version/.test(message));
    assert.equal(warnings.length, 1);
    assert.match(warnings[0].message, /Native rendering is retained/);
    assert.doesNotMatch(h.text(), /renderer failed|Cannot read properties/, "unsupported history must render its valid legacy toolCalls, not a host renderer error box");
  } finally { await h.cleanup(); }
});

// Pi clears before renderSessionItems. Keep the other harness path as well: the standalone probe clears inside it.
function rebuildH02(h: Awaited<ReturnType<typeof harness>>) {
  h.mode.clearOutsideRender = true;
  try {
    h.chat.clear();
    h.mode.renderSessionItems(h.branch.map((entry) => entry.type === "message" ? entry.message : entry));
  } finally { delete h.mode.clearOutsideRender; }
}

async function runH02(h: Awaited<ReturnType<typeof harness>>, n: number) {
  h.user(`h02-boundary-${n}`);
  h.branch.at(-1)!.message.content = `H02 user ${n}`;
  await h.dispatch("agent_start");
  await h.run(async (listener) => {
    await flushHost();
    turn(listener, `h02-tool-${n}-first`); finishTool(listener, `h02-tool-${n}-first`, `H02 output ${n} first`);
    turn(listener, `h02-tool-${n}-second`); finishTool(listener, `h02-tool-${n}-second`, `H02 output ${n} second`);
    agyText(listener, `H02 answer ${n}`);
    await flushHost(); return completion;
  }, { forward: true });
  await h.dispatch("agent_settled");
}

for (const rounds of [1, 2]) test(`H02 AGY: ${rounds} persisted rounds keep their slots across reload, refresh and fresh recovery`, async () => {
  const h = await harness();
  let fresh: Awaited<ReturnType<typeof harness>> | undefined;
  const verify = (host: typeof h) => {
    assert.equal(host.bases().length, 0);
    assert.equal(host.controller.current, undefined);
    const groups = host.controller.frames.map((frame) => frame.group);
    assert.equal(groups.length, rounds);
    const positions = host.chat.children.filter((child: Any) => child.constructor.name !== "Spacer");
    for (let i = 0; i < rounds; i++) {
      const n = i + 1;
      const at = positions.indexOf(groups[i]);
      assert.equal(positions[at - 1].constructor.name, "UserMessageComponent");
      assert.match(positions[at - 1].render(100).map(stripTerminalSequences).join("\n"), new RegExp(`H02 user ${n}`));
      const answer = positions[at + 1].render(100).map(stripTerminalSequences).join("\n");
      assert.match(answer, new RegExp(`H02 answer ${n}[\\s\\S]*Completed ·`));
      assert.equal((answer.match(/Completed ·/g) ?? []).length, 1);
      assert.equal(groups[i].expanded, false);
      assert.deepEqual(groups[i].entries.map((entry) => (entry.component as Any).toolCallId), [`h02-tool-${n}-first`, `h02-tool-${n}-second`]);
      groups[i].setExpanded(true);
      const text = groups[i].render(100).map(stripTerminalSequences).join("\n");
      for (const suffix of ["first", "second"]) assert.equal((text.match(new RegExp(`H02 output ${n} ${suffix}`, "g")) ?? []).length, 1);
      assert.doesNotMatch(text, new RegExp(`H02 (?:output ${n === 1 ? 2 : 1}|answer)`));
    }
    assert.equal((host.text().match(/Completed · \d+(?:ms|s)/g) ?? []).length, rounds);
  };
  try {
    await h.loadNative(); await h.loadVisor();
    for (let n = 1; n <= rounds; n++) await runH02(h, n);
    assert.equal(h.branch.filter((entry) => entry.customType === TOOLS_ENTRY).length, rounds);
    await h.unload("visor"); await h.loadVisor();
    for (let pass = 0; pass < 3; pass++) {
      rebuildH02(h);
      await h.emit("session_start", { reason: "reload" }, "visor");
      verify(h);
    }
    const branch = structuredClone(h.branch);
    await h.cleanup();
    fresh = await harness(); fresh.setBranch(branch);
    await fresh.loadNative(); await fresh.loadVisor(); rebuildH02(fresh);
    verify(fresh);
    const history = fresh.controller.frames.map((frame) => frame.group);
    await runH02(fresh, rounds + 1);
    assert.deepEqual(fresh.controller.frames.slice(0, rounds).map((frame) => frame.group), history);
    assert.deepEqual(fresh.controller.frames.at(-1)!.group.entries.map((entry) => (entry.component as Any).toolCallId),
      [`h02-tool-${rounds + 1}-first`, `h02-tool-${rounds + 1}-second`]);
  } finally { await fresh?.cleanup(); await h.cleanup(); }
});

test("H02 AGY: mixed Pi history, legacy and untrusted boundary; claim and second mount failure restore native slots", async () => {
  const h = await harness();
  try {
    await h.loadNative(); await h.loadVisor(); await runH02(h, 1); await runH02(h, 2); await runH02(h, 3);
    h.setBranch(structuredClone(h.branch));
    const records = h.branch.filter((entry) => entry.customType === TOOLS_ENTRY);
    delete records[1].data.ui; // Producer's legitimate legacy payload; original position unchanged.
    records[2].data.ui.request.boundaryEntryId = "h02-boundary-1"; // Slot now contradicts the explicit boundary.
    const piUser = { type: "message", id: "h02-pi-user", message: { role: "user", content: "H02 ordinary user" } };
    const piCall = { type: "message", id: "h02-pi-call", message: p0Message([{ type: "toolCall", id: "h02-pi-tool", name: "fixture_hold", arguments: {} }], "toolUse") };
    const piAnswer = { type: "message", id: "h02-pi-final", message: p0Message([{ type: "text", text: "H02 ordinary answer" }], "stop") };
    h.branch.splice(h.branch.findIndex((entry) => entry.id === "h02-boundary-2"), 0, piUser, piCall, piAnswer);
    const renderBranch = h.mode.renderBranch;
    h.mode.renderBranch = function () {
      const add = this.addMessageToChat;
      this.addMessageToChat = function (message: Any) {
        add.call(this, message);
        if (message === piCall.message) {
          const tool = new Pi.ToolExecutionComponent("fixture_hold", "h02-pi-tool", {}, {}, undefined, this.ui, process.cwd());
          chat.addChild(tool);
          tool.updateResult({ content: [{ type: "text", text: "H02 ordinary output" }], details: undefined, isError: false }, false);
        }
      };
      try { renderBranch.call(this); } finally { this.addMessageToChat = add; }
    };
    const chat = h.chat;
    const assertFallback = (indices: number[]) => {
      const items = chat.children.filter((child: Any) => child.constructor.name !== "Spacer");
      assert.deepEqual(h.bases().map((base) => base.entry.id), indices.map((i) => records[i].id));
      for (const i of indices) {
        const base = h.bases().find((component) => component.entry.id === records[i].id)!;
        const at = items.indexOf(base);
        assert.match(items[at - 1].render(100).map(stripTerminalSequences).join("\n"), new RegExp(`H02 user ${i + 1}`));
        assert.match(items[at + 1].render(100).map(stripTerminalSequences).join("\n"), new RegExp(`H02 answer ${i + 1}`));
        base.setExpanded(true);
        assert.match(base.render(100).map(stripTerminalSequences).join("\n"), new RegExp(`H02 output ${i + 1} first`));
      }
      assert.match(h.text(), /H02 ordinary answer/);
      const pi = h.controller.frames.find(({ group }) => group.entries.some(({ component }) => (component as Any).toolCallId === "h02-pi-tool"))!;
      const at = items.indexOf(pi.group);
      assert.match(items[at - 1].render(100).map(stripTerminalSequences).join("\n"), /H02 ordinary user/);
      assert.match(items[at + 1].render(100).map(stripTerminalSequences).join("\n"), /H02 ordinary answer/);
    };
    const checkNumbers = (...numbers: number[]) => {
      const groups = h.chat.children.filter((child: Any) => child.__visorRunGroup) as Any[];
      assert.equal(groups.length, numbers.length);
      for (const group of groups) {
        group.setLayerExpanded(true);
        const lines = group.render(100).map(stripTerminalSequences);
        assert.match(lines[0], /▾ ● \d+ tools?/);
        assert.match(lines.at(-1), /▴ Collapse/);
      }
    };
    rebuildH02(h); assertFallback([2]); checkNumbers(1, 2, 3);
    rebuildH02(h); assertFallback([2]); checkNumbers(1, 2, 3);
    const blocked = structuredClone(records[2].data.ui.request);
    blocked.boundaryEntryId = "h02-boundary-3"; blocked.revision++;
    blocked.tools[0].outputText = "H02 must stay Native";
    const connected = h.connections.at(-1)!;
    connected.deliver({ ...connected.snapshot!, sequence: connected.snapshot!.sequence + 1, request: blocked });
    assertFallback([2]); checkNumbers(1, 2, 3);
    assert.doesNotMatch(h.text(), /H02 must stay Native/);
    h.setFault("claim"); await h.emit("session_start", { reason: "reload" }, "visor");
    assertFallback([0, 1, 2]); assert.equal(h.controller.frames.length, 1);
    h.setFault(undefined);
    let mounts = 0;
    h.mode.getRegisteredToolDefinition = () => { if (++mounts === 3) throw new Error("H02 second request mount failed"); };
    await h.emit("session_start", { reason: "reload" }, "visor");
    assert.equal(mounts, 3);
    assertFallback([0, 1, 2]); assert.equal(h.controller.frames.length, 1);
    delete h.mode.getRegisteredToolDefinition;
    await h.emit("session_start", { reason: "reload" }, "visor");
    assertFallback([2]); checkNumbers(1, 2, 3);
    await h.unload("native"); // A real provider release, not a rebuild or rejection.
    assertFallback([0, 1, 2]); checkNumbers(1);
    await h.selectPi(); h.user(); await h.dispatch("agent_start");
    h.chat.addChild(new Pi.ToolExecutionComponent("fixture_hold", "h02-pi-after-release", {}, {}, undefined, h.mode.ui, process.cwd()));
    checkNumbers(1, 2);
  } finally { await h.cleanup(); }
});

test("H02 AGY: custom-message boundary, same-request dedup and release use the exact Native slots", async () => {
  const h = await harness();
  try {
    await h.loadNative(); await h.loadVisor(); await runH02(h, 1); await runH02(h, 2);
    const branch = structuredClone(h.branch);
    const first = branch.find((entry) => entry.customType === TOOLS_ENTRY)!;
    const anchor = branch.findIndex((entry) => entry.id === "h02-boundary-1");
    branch[anchor] = { type: "custom_message", id: "h02-boundary-1", customType: "synthetic-trigger" };
    first.data.ui.request.requestId = "z-h02-first-request";
    const duplicate = structuredClone(first);
    duplicate.id = "h02-duplicate-entry"; duplicate.data.ui.request.revision++;
    duplicate.data.ui.request.tools[0].outputText = "H02 enriched duplicate result";
    branch.splice(branch.indexOf(first) + 1, 0, duplicate);
    const second = branch.find((entry) => entry.customType === TOOLS_ENTRY && entry.data.ui.request.boundaryEntryId === "h02-boundary-2")!;
    second.data.ui.request.requestId = "a-h02-second-request";
    h.setBranch(branch);
    rebuildH02(h);
    assert.equal(h.bases().length, 0);
    const groups = h.controller.frames.map(({ group }) => group);
    assert.deepEqual(groups.map((group) => group.counts.tools), [2, 2]);
    groups[0].setExpanded(true);
    assert.match(groups[0].render(100).map(stripTerminalSequences).join("\n"), /H02 enriched duplicate result/);
    const text = h.text();
    assert.ok(text.indexOf("● 2 tools") < text.indexOf("H02 answer 1"));
    assert.ok(text.indexOf("H02 answer 1") < text.lastIndexOf("● 2 tools"));
    assert.ok(text.lastIndexOf("● 2 tools") < text.indexOf("H02 answer 2"));
    await h.unload("visor", "exit");
    assert.deepEqual(h.bases().map((base) => base.entry.id), [first.id, duplicate.id, second.id]);
    const children = h.chat.children;
    assert.equal(children.indexOf(h.bases()[1]), children.indexOf(h.bases()[0]) + 1);
    assert.match(children[children.indexOf(h.bases()[1]) + 1].render(100).map(stripTerminalSequences).join("\n"), /H02 answer 1/);
  } finally { await h.cleanup(); }
});

test("H02 AGY: newest connect and terminal revisions enrich the original slot, never revive Working", async () => {
  const h = await harness();
  try {
    await h.loadNative(); await h.loadVisor(); await runH02(h, 1);
    const persisted = h.branch.find((entry) => entry.customType === TOOLS_ENTRY)!;
    const newer = structuredClone(persisted.data.ui.request) as RequestEvent["request"];
    newer.revision++; newer.tools[0].outputText = "H02 connect enrichment"; newer.tools[0].durationMs = 2000;
    h.setSnapshotRequests([newer]); rebuildH02(h);
    const frame = h.controller.frames[0];
    const entry = frame.group.entries[0];
    const component = entry.component as Any;
    assert.match(component.result.content[0].text, /H02 connect enrichment/);
    assert.equal(component.result.durationMs, 2000);
    assert.equal(frame.group.expanded, false);
    const connection = h.connections.at(-1)!;
    const snapshot = connection.snapshot!;
    let sequence = snapshot.sequence;
    const deliver = (request: RequestEvent["request"]) => connection.deliver({ ...snapshot, sequence: ++sequence, request });
    const latest = structuredClone(newer); latest.revision++;
    latest.tools[0].outputText = "H02 terminal enrichment"; latest.tools[0].durationMs = 9000;
    frame.group.setExpanded(true);
    (frame.group.entries[1].component as Any).setExpanded(false);
    const renderedBefore = h.text();
    assert.match(renderedBefore, /H02 connect enrichment/);
    deliver(latest);
    assert.equal(h.controller.current, undefined);
    assert.deepEqual(h.controller.frames, [frame]);
    assert.equal(frame.group.entries[0], entry);
    assert.equal(frame.group.expanded, true);
    assert.equal(component.expanded, true);
    assert.equal((frame.group.entries[1].component as Any).expanded, false);
    assert.match(h.text(), /H02 terminal enrichment/);
    assert.equal(component.result.durationMs, 9000);
    const stable = h.text();
    const stale = structuredClone(newer);
    stale.tools[0].outputText = "H02 stale result";
    deliver(stale); deliver({ ...stale, revision: latest.revision });
    deliver({ ...stale, revision: latest.revision + 1, outcome: "running", phase: "executing" });
    assert.equal(h.text(), stable);
    assert.equal(frame.group.model.live, false);
    assert.equal(h.workingText(), "");
    h.setSnapshotRequests([{ ...stale, revision: latest.revision + 5, outcome: "running", phase: "executing" }]);
    rebuildH02(h);
    const rebuilt = h.controller.frames[0].group;
    assert.equal(rebuilt.model.live, false);
    assert.equal((rebuilt.entries[0].component as Any).result.content[0].text, persisted.data.ui.request.tools[0].outputText);
    await h.unload("native");
    const [base] = h.bases();
    assert.equal(h.bases().length, 1);
    assert.equal(base.entry, persisted);
    base.setExpanded(true);
    assert.match(h.text(), /H02 output 1 first[\s\S]*H02 answer 1[\s\S]*Completed ·/);
  } finally { await h.cleanup(); }
});

const clockRows = (text: string) => text.match(/\b\d\d:\d\d:\d\d\b/g) ?? [];
const clockInstant = (turn: number) => new Date(2024, 8, 12, 9, 30, turn).getTime();

const userClockRows = (h: Awaited<ReturnType<typeof harness>>, width = 80) => h.chat.children
  .filter((child) => child.constructor.name === "UserMessageComponent")
  .map((child) => clockRows(stripTerminalSequences(child.render(width)[0] ?? "")));

test("turn clock: Pi user row is visible while Waiting and stays fixed through thinking, prose, tools and cancellation", async () => {
  const h = await harness();
  const at = clockInstant(1);
  const answer = async (label: string, timestamp = clockInstant(4)) => {
    const message = { ...p0Message([{ type: "text", text: label }], "stop"), timestamp };
    await h.dispatch("message_start", { message }); await h.dispatch("message_end", { message });
  };
  try {
    await h.loadVisor(); await h.dispatch("agent_start");
    assert.deepEqual(clockRows(h.text()), [], "nothing to decorate before chat mount");
    h.user("turn-clock-pi", at);
    assert.equal(h.workingText(), "Waiting · 0s");
    assert.deepEqual(userClockRows(h), [[formatTime(at)]]);
    const thinking = p0Message([{ type: "thinking", thinking: "Clock Pi first thought" }]);
    await h.dispatch("message_start", { message: thinking });
    await h.dispatch("message_update", { message: thinking, assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "Clock Pi first thought" } });
    assert.deepEqual(userClockRows(h), [[formatTime(at)]]);
    await answer("Clock Pi first prose"); await answer("Clock Pi follow-up prose");
    assert.deepEqual(clockRows(h.text()), [formatTime(at)]);
    const user = h.chat.children.find((child) => child.constructor.name === "UserMessageComponent")!;
    assert.equal(visibleWidth(user.render(80)[0]), 80);
    assert.match(stripTerminalSequences(user.render(80)[0]), new RegExp(`${formatTime(at)}$`));
    assert.deepEqual(clockRows(h.text(9)), [], "an undersized row omits the clock");
    const call = p0Message([{ type: "toolCall", name: "fixture_hold", arguments: {}, id: "turn-clock-late-pi" }], "toolUse");
    await h.dispatch("message_start", { message: call }); await h.dispatch("message_end", { message: call });
    assert.deepEqual(clockRows(h.text()), [formatTime(at)]);
    assert.deepEqual(userClockRows(h), [[formatTime(at)]]);
    assert.deepEqual(clockRows(h.controller.current!.group.render(100).map(stripTerminalSequences).join("\n")), []);
    await answer("Clock Pi actual answer"); await h.dispatch("agent_settled");
    assert.deepEqual(clockRows(h.text()), [formatTime(at)]);
    assert.match(h.text(), /Clock Pi actual answer/);
    h.user("turn-clock-pi-no-tool", 0); await h.dispatch("agent_start");
    await answer("Clock Pi response fallback", clockInstant(7));
    await h.dispatch("agent_settled");
    assert.deepEqual(clockRows(h.text()), [formatTime(at)], "assistant time never fills an unknown user time");
    assert.equal(h.controller.frames.length, 1);
    h.user("turn-clock-pi-cancel", at); await h.dispatch("agent_start");
    assert.equal(h.workingText(), "Waiting · 0s");
    assert.deepEqual(userClockRows(h), [[formatTime(at)], [], [formatTime(at)]]);
    await h.dispatch("agent_settled", { outcome: "cancelled" });
    assert.deepEqual(clockRows(h.text()), [formatTime(at), formatTime(at)]);
  } finally { await h.cleanup(); }
});

test("turn clock: AGY first-frame placement survives tools, mixed history, disk reopen and branch switch", async () => {
  const h = await harness();
  let fresh: Awaited<ReturnType<typeof harness>> | undefined;
  const root = await mkdtemp(join(tmpdir(), "visor-turn-clock-reopen-"));
  const agyToolAt = clockInstant(11), agyTextAt = clockInstant(12), piAt = clockInstant(13), piToolAt = clockInstant(14);
  const restorePiTools = (host: typeof h) => {
    const render = host.mode.renderBranch;
    host.mode.renderBranch = function () {
      const add = this.addMessageToChat;
      this.addMessageToChat = function (message: Any) {
        add.call(this, message);
        if (message.role === "assistant") for (const block of message.content) {
          if (block.type === "toolCall") host.chat.addChild(new Pi.ToolExecutionComponent(block.name, block.id, block.arguments, {}, undefined, this.ui, process.cwd()));
        }
      };
      try { render.call(this); } finally { this.addMessageToChat = add; }
    };
  };
  const check = (host: typeof h) => {
    const text = host.text(120);
    assert.deepEqual(clockRows(text), [formatTime(agyToolAt), formatTime(agyTextAt), formatTime(piAt), formatTime(piToolAt)]);
    assert.deepEqual(userClockRows(host), [[formatTime(agyToolAt)], [formatTime(agyTextAt)], [formatTime(piAt)], [], [formatTime(piToolAt)]]);
    assert.doesNotMatch(text.slice(text.indexOf("Clock ordinary restored text"), text.indexOf("Pi with tool")), /Completed|\d+s/);
    assert.match(text, /● 1 tool[\s\S]*● 1 tool[\s\S]*● 1 tool/);
    assert.equal(host.controller.frames.length, 3, "two AGY requests share one user clock, Pi owns a separate Run");
    assert.deepEqual(clockRows(host.controller.frames[1].group.render(120).map(stripTerminalSequences).join("\n")), []);
  };
  try {
    await h.loadNative(); await h.loadVisor(); h.user("turn-clock-agy-tool", agyToolAt); await h.dispatch("agent_start");
    assert.equal(h.workingText(), "Waiting · 0s");
    assert.deepEqual(userClockRows(h), [[formatTime(agyToolAt)]]);
    await h.run(async (listener) => {
      listener.onUpdate({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Synthetic clock thought" } });
      await flushHost();
      assert.deepEqual(clockRows(h.text()), [formatTime(agyToolAt)]);
      assert.deepEqual(userClockRows(h), [[formatTime(agyToolAt)]]);
      agyText(listener, "Clock AGY prelude"); await flushHost();
      assert.deepEqual(clockRows(h.text()), [formatTime(agyToolAt)]);
      turn(listener, "turn-clock-late-agy"); await flushHost();
      assert.deepEqual(clockRows(h.text()), [formatTime(agyToolAt)]);
      assert.match(h.text(), /● 1 tool/);
      assert.deepEqual(userClockRows(h), [[formatTime(agyToolAt)]]);
      finishTool(listener, "turn-clock-late-agy"); agyText(listener, "Clock AGY final body"); return completion;
    }, { forward: true });
    await h.dispatch("agent_settled");
    h.user("turn-clock-agy-no-tool", agyTextAt); await h.dispatch("agent_start");
    assert.deepEqual(userClockRows(h), [[formatTime(agyToolAt)], [formatTime(agyTextAt)]]);
    await h.run(async (listener) => { agyText(listener, "Clock AGY has no tool"); return completion; }, { forward: true });
    await h.dispatch("agent_settled");
    assert.deepEqual(clockRows(h.text()), [formatTime(agyToolAt), formatTime(agyTextAt)]);
    // Host cancels while still waiting, before invoking the provider for the next turn.
    h.user("clock-agy-cancel", agyTextAt); await h.dispatch("agent_start");
    assert.equal(h.workingText(), "Waiting · 0s");
    assert.deepEqual(userClockRows(h), [[formatTime(agyToolAt)], [formatTime(agyTextAt)], [formatTime(agyTextAt)]]);
    await h.dispatch("agent_settled", { outcome: "cancelled" });
    assert.deepEqual(clockRows(h.text()), [formatTime(agyToolAt), formatTime(agyTextAt), formatTime(agyTextAt)]);
    h.branch.splice(h.branch.findIndex((entry) => entry.id === "clock-agy-cancel"), 1);
    const agyRecord = h.branch.find((entry) => entry.customType === TOOLS_ENTRY)!;
    const secondRun = structuredClone(agyRecord);
    secondRun.id = "turn-clock-second-agy-slot";
    secondRun.data.ui.request.requestId = "turn-clock-second-agy-request";
    secondRun.data.ui.request.tools[0].toolCallId = "turn-clock-second-agy-tool";
    h.branch.splice(h.branch.indexOf(agyRecord) + 1, 0, secondRun);
    await h.selectPi();
    h.branch.push({ type: "message", id: "turn-clock-old-pi", timestamp: new Date(piAt).toISOString(), message: { role: "user", content: "Original persisted Pi user" } });
    h.branch.push({ type: "message", id: "turn-clock-old-pi-answer", message: p0Message([{ type: "text", text: "Clock ordinary restored text" }], "stop") });
    h.branch.push({ type: "message", id: "turn-clock-old-pi-second", message: p0Message([{ type: "text", text: "Clock ordinary restored follow-up" }], "stop") });
    h.branch.push({ type: "message", id: "turn-clock-unknown-user", message: { role: "user", timestamp: 0, content: "No reliable time" } });
    h.branch.push({ type: "message", id: "turn-clock-unknown-answer", message: { ...p0Message([{ type: "text", text: "Clockless historical answer" }], "stop"), timestamp: 0 } });
    h.branch.push({ type: "message", id: "turn-clock-pi-with-tool", message: { role: "user", timestamp: piToolAt, content: "Pi with tool" } });
    h.branch.push({ type: "message", id: "turn-clock-pi-call", message: p0Message([{ type: "toolCall", id: "restored-clock-pi", name: "fixture_hold", arguments: {} }], "toolUse") });
    h.branch.push({ type: "message", id: "turn-clock-pi-after-tool", message: p0Message([{ type: "text", text: "Pi answer after tool" }], "stop") });
    restorePiTools(h);
    await h.unload("visor"); await h.loadVisor(); rebuildH02(h);
    await h.emit("session_start", { reason: "reload" }, "visor"); check(h);
    rebuildH02(h); check(h);
    // Losing the AGY lease changes Run ownership, not user clocks.
    h.setFault("claim"); await h.emit("session_start", { reason: "reload" }, "visor");
    assert.deepEqual(clockRows(h.text()), [formatTime(agyToolAt), formatTime(agyTextAt), formatTime(piAt), formatTime(piToolAt)]);
    assert.equal(h.bases().length, 2);
    const file = join(root, "clock-branch.jsonl");
    const iso = new Date(agyToolAt).toISOString();
    const persisted = [{ type: "session", version: 3, id: "turn-clock-disk-synth", timestamp: iso, cwd: root },
      ...h.branch.map((entry, i) => ({ timestamp: entry.id === "turn-clock-unknown-user" ? "unknown" : iso, ...entry, parentId: h.branch[i - 1]?.id ?? null })),
      { type: "message", id: "clock-alternate", timestamp: iso, parentId: "turn-clock-old-pi", message: { role: "user", content: "Alternate branch", timestamp: agyToolAt } }];
    const bytes = persisted.map((entry) => JSON.stringify(entry)).join("\n") + "\n";
    await writeFile(file, bytes);
    await h.cleanup();
    const reopened = Pi.SessionManager.open(file, root);
    fresh = await harness(); fresh.setBranch(reopened.getBranch(h.branch.at(-1)!.id)); restorePiTools(fresh);
    await fresh.loadNative(); await fresh.loadVisor(); rebuildH02(fresh); check(fresh);
    fresh.setBranch(reopened.getBranch("clock-alternate")); rebuildH02(fresh);
    assert.deepEqual(clockRows(fresh.text()), [formatTime(agyToolAt), formatTime(agyTextAt), formatTime(piAt), formatTime(agyToolAt)]);
    assert.doesNotMatch(fresh.text(), /Pi with tool/);
    fresh.setBranch(reopened.getBranch(h.branch.at(-1)!.id)); rebuildH02(fresh); check(fresh);
    assert.equal(await readFile(file, "utf8"), bytes, "rendering clocks never rewrites the session");
  } finally { await fresh?.cleanup(); await h.cleanup(); await rm(root, { force: true, recursive: true }); }
});

const p0Message = (content: Any[] = [], stopReason = "pending"): Any => ({ role: "assistant", provider: "synth-pi", api: "synth", model: "synth", timestamp: Date.now(), content, stopReason, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });

test("P0 joint: idle Native claim does not block ordinary Pi Waiting → first response timer → one final body summary", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 1_700_000_000_000 });
  const h = await harness();
  try {
    await h.loadNative(); await h.loadVisor(); h.user();
    const claimed = h.connections.at(-1)!.connection!;
    await h.selectPi();
    await h.dispatch("agent_start");
    assert.equal(h.workingText(), "Waiting · 0s");
    const message = p0Message();
    await h.dispatch("message_start", { message });
    await h.dispatch("message_update", { message, assistantMessageEvent: { type: "text_delta", delta: "" } });
    t.mock.timers.tick(4_000);
    assert.equal(h.workingText(), "Waiting · 4s");
    assert.doesNotMatch(h.text(), /Completed/);
    message.content = [{ type: "thinking", thinking: "synthetic reasoning" }];
    await h.dispatch("message_update", { message, assistantMessageEvent: { type: "thinking_delta", delta: "synthetic reasoning", contentIndex: 0 } });
    assert.match(h.workingText(), /^Working · 4s$/);
    t.mock.timers.tick(12_000);
    assert.match(h.workingText(), /^Working · 16s$/);
    message.content = [{ type: "text", text: "synthetic final answer" }];
    await h.dispatch("message_update", { message, assistantMessageEvent: { type: "text_delta", delta: "synthetic final answer" } });
    assert.doesNotMatch(h.text(), /Completed/);
    message.stopReason = "stop";
    await h.dispatch("message_end", { message });
    assert.match(h.workingText(), /Working · 16s/);
    assert.doesNotMatch(h.text(), /Completed/);
    await h.dispatch("agent_before_settle", { outcome: "completed", continue: false });
    await h.dispatch("agent_settled", { aborted: false });
    assert.equal(h.workingText(), "");
    assert.equal((h.text().match(/Completed · 16s/g) ?? []).length, 1);
    assert.ok(h.text().indexOf("Completed · 16s") > h.text().indexOf("synthetic final answer"));
    t.mock.timers.tick(20_000);
    await h.dispatch("agent_settled", { aborted: false });
    assert.equal((h.text().match(/Completed · 16s/g) ?? []).length, 1);
    assert.equal(h.workingText(), "");
    assert.equal(claimed.claim(), true, "Pi activity never relinquishes Native presentation claim");
  } finally { await h.cleanup(); }
});

test("P0 joint: actual AGY request retains one writer, tool silence keeps total time, provider end waits for whole-loop settlement", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 1_700_000_100_000 });
  const h = await harness();
  try {
    await h.loadNative(); await h.loadVisor(); h.user(); await h.dispatch("agent_start");
    assert.equal(h.workingText(), "Waiting · 0s");
    h.working.length = 0;
    await h.run(async (listener) => {
      assert.equal(h.workingText(), "Waiting · 0s", "connecting/thinking phase metadata is not actual model response");
      turn(listener);
      t.mock.timers.tick(18_000);
      assert.match(h.workingText(), /Working · 18s/);
      await h.emit("agent_end", { messages: [] });
      assert.match(h.workingText(), /Working · 18s/);
      finishTool(listener);
      listener.onUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "synthetic AGY final answer" } });
      return completion;
    }, { forward: true });
    assert.equal(h.working.length, 0, "Native does not write while the actual Visor holder owns presentation");
    assert.match(h.workingText(), /Working · 18s/, "provider terminal alone is not whole-loop terminal");
    assert.equal((h.text().match(/Completed · 18s/g) ?? []).length, 0);
    await h.dispatch("agent_before_settle", { outcome: "completed", continue: false });
    await h.dispatch("agent_settled", { aborted: false });
    assert.equal(h.workingText(), "");
    assert.equal((h.text().match(/Completed · 18s/g) ?? []).length, 1);
    assert.ok(h.text().indexOf("Completed · 18s") > h.text().indexOf("synthetic AGY final answer"));
    assert.equal(h.bases().length, 0);
  } finally { await h.cleanup(); }
});

const flushHost = async () => { for (let i = 0; i < 4; i++) await new Promise<void>((resolve) => setImmediate(resolve)); };
const agyText = (listener: Any, text: string) => listener.onUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });

for (const label of ["Reflecting…", ""]) test(`H01-B AGY: one native Thought slot across three intervals (label=${JSON.stringify(label)})`, async () => {
  const h = await harness();
  try {
    await h.loadNative(); await h.loadVisor(); h.user(); await h.dispatch("agent_start");
    let owner: Any;
    const lines = () => owner.contentContainer.children.filter((child: Any) => child.__visorThoughtLine);
    const sample = (label: "Thinking" | "Thought", count: number) => {
      assert.equal(lines().length, 1, "the native tree holds only one aggregate slot");
      const summaries = h.text(120).match(/● (?:Thought|Thinking)\b[^\n]*/g) ?? [];
      assert.equal(summaries.length, 1, "only one summary is actually painted");
      assert.match(summaries[0], new RegExp(`^● ${label} · .*~${count} out`));
    };
    const segments = ["Synthetic thinking fixture 1", "Synthetic thinking fixture 2", "Synthetic thinking fixture 3"];
    const notes = ["Synthetic commentary 1", "Synthetic commentary 2", "Synthetic commentary 3"];
    const events = await h.run(async (listener) => {
      await flushHost(); owner = h.mode.streamingComponent; owner.setHiddenThinkingLabel(label);
      for (const [i, thought] of segments.entries()) {
        listener.onUpdate({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: thought } });
        await flushHost(); sample("Thinking", (i + 1) * 7);
        agyText(listener, notes[i]); await flushHost();
        turn(listener, `h01b-thought-${i}`); await flushHost(); sample("Thought", (i + 1) * 7);
        finishTool(listener, `h01b-thought-${i}`);
      }
      agyText(listener, "Synthetic final outside Thought"); await flushHost();
      return completion;
    }, { forward: true });
    await h.dispatch("agent_settled");
    assert.equal(h.controller.frames.length, 3);
    const group = h.controller.frames[0].group;
    assert.equal(group.counts.notes, 0);
    group.setLayerExpanded(true);
    sample("Thought", 21);
    owner.invalidate(); sample("Thought", 21);
    assert.equal(lines()[0].handleMouse({ type: "click", button: "left", x: 0, y: 0, width: 120, height: 1 })?.handled, true);
    for (const hidden of [false, true]) {
      h.mode.hideThinkingBlock = hidden;
      h.mode.updateThinkingBlockVisibility(); // The native redraw path behind Ctrl+T, without saving settings.
      sample("Thought", 21);
      const text = h.text(120);
      for (const piece of [...segments, ...notes, "Synthetic final outside Thought", "Completed ·"]) {
        assert.equal(text.split(piece).length - 1, 1, `${piece} is visible once`);
      }
      assert.ok(notes.every((note, i) => i === 0 || text.indexOf(notes[i - 1]) < text.indexOf(note)));
      const runText = group.render(120).map(stripTerminalSequences).join("\n");
      assert.doesNotMatch(runText, /Synthetic final outside Thought|Completed · \ds/);
    }
    lines()[0].setExpanded(false); sample("Thought", 21);
    for (const segment of segments) assert.ok(!h.text(120).includes(segment));
    assert.deepEqual(events.find((event) => event.type === "done").message.content.map((block: Any) => block.thinking ?? block.text),
      [segments[0], notes[0], segments[1], notes[1], segments[2], notes[2], "Synthetic final outside Thought"]);
    assert.equal(h.branch.filter((entry) => entry.customType === "pi-visor:turn-footer").length, 1);
  } finally { await h.cleanup(); }
});

for (const endFirst of [false, true]) test(`joint AGY: real unbroken assistant stream keeps Commentary outside segmented Runs (${endFirst ? "text_end first" : "tool snapshot first"})`, async () => {
  const h = await harness();
  try {
    await h.loadNative(); await h.loadVisor(); h.user(); await h.dispatch("agent_start");
    const events = await h.run(async (listener) => {
      turn(listener, "prose-first"); finishTool(listener, "prose-first");
      agyText(listener, "Synthetic intermediate prose"); await flushHost();
      const owner = h.mode.streamingComponent;
      const group = h.controller.frames[0].group;
      assert.equal(group.expanded, false);
      if (endFirst) {
        finishTool(listener, "prose-first", "enriched old result"); await flushHost();
        assert.equal(group.expanded, false);
        assert.equal(group.counts.notes, 0);
      }
      turn(listener, "prose-second");
      await flushHost();
      assert.equal(h.mode.streamingComponent, owner);
      assert.ok(h.chat.children.includes(owner), "streaming assistant remains in the original transcript slot");
      assert.equal(h.controller.frames.length, 2);
      const secondGroup = h.controller.frames[1].group;
      assert.equal(group.expanded, false);
      assert.equal(secondGroup.expanded, true);
      assert.equal(group.counts.notes, 0);
      assert.equal(secondGroup.counts.notes, 0);
      const text = h.text();
      assert.equal((text.match(/Synthetic intermediate prose/g) ?? []).length, 1);
      owner.invalidate();
      assert.equal((h.text().match(/Synthetic intermediate prose/g) ?? []).length, 1, "native redraw does not duplicate prose");
      finishTool(listener, "prose-second");
      agyText(listener, "Synthetic final prose"); await flushHost();
      assert.equal(secondGroup.expanded, false);
      assert.match(h.text(), /Synthetic final prose/);
      return completion;
    }, { forward: true });
    await h.dispatch("agent_settled");
    assert.equal(events.filter((e) => e.type === "start").length, 1);
    assert.equal(events.filter((e) => e.type === "done").length, 1);
    const done = events.find((e) => e.type === "done");
    assert.deepEqual(done.message.content.filter((b: Any) => b.type === "text").map((b: Any) => b.text), ["Synthetic intermediate prose", "Synthetic final prose"]);
    const group = h.controller.frames[0].group;
    assert.equal(group.expanded, false);
    group.setLayerExpanded(true);
    assert.equal(group.counts.notes, 0);
    assert.doesNotMatch(group.render(100).join("\n"), /Synthetic final prose/);
    assert.equal((h.text().match(/Synthetic intermediate prose/g) ?? []).length, 1);
    await h.unload("visor");
    assert.equal((h.text().match(/Synthetic intermediate prose/g) ?? []).length, 1, "release retains the original native text block");
  } finally { await h.cleanup(); }
});

for (const drainStart of [true, false]) test(`joint AGY burst: writing epoch splits segmented Run while host text is queued (flush before burst=${drainStart})`, async () => {
  const h = await harness();
  try {
    await h.loadNative(); await h.loadVisor(); h.user(); await h.dispatch("agent_start");
    const result = await h.run(async (listener) => {
      turn(listener, "burst-first"); finishTool(listener, "burst-first");
      if (drainStart) await flushHost();
      const firstGroup = h.controller.frames[0].group;
      agyText(listener, "Synthetic burst intermediate");
      turn(listener, "burst-second"); // No host flush between these producer events.
      assert.equal(firstGroup.counts.notes, 0);
      await flushHost();
      assert.equal(h.controller.frames.length, 2);
      const secondGroup = h.controller.frames[1].group;
      assert.equal(secondGroup.expanded, true, "late consumption of earlier prose cannot fold the newly opened Run");
      assert.equal((h.text().match(/Synthetic burst intermediate/g) ?? []).length, 1);
      finishTool(listener, "burst-second");
      turn(listener, "burst-third");
      agyText(listener, "Synthetic burst final"); // Reverse producer order, also without flushing.
      finishTool(listener, "burst-third");
      await flushHost();
      assert.equal(secondGroup.expanded, false, "new text after the last call must fold the Run");
      assert.equal(secondGroup.counts.notes, 0);
      assert.match(h.text(), /Synthetic burst final/);
      assert.doesNotMatch(secondGroup.render(100).join("\n"), /Synthetic burst final/);
      return completion;
    }, { forward: true });
    const final = result.find((e) => e.type === "done");
    assert.deepEqual(final.message.content.filter((b: Any) => b.type === "text").map((b: Any) => b.text), ["Synthetic burst intermediate", "Synthetic burst final"]);
  } finally { await h.cleanup(); }
});

test("joint AGY: a known request's first late tool stays readable with its original user, never current", async () => {
  const h = await harness();
  try {
    await h.loadNative(); await h.loadVisor(); h.user("old-prose-user"); await h.dispatch("agent_start");
    await h.run(async (listener) => {
      agyText(listener, "old user prose"); await flushHost();
      assert.equal(h.controller.frames.length, 0);
      h.user("new-prose-user");
      const nextUser = h.chat.children.at(-1)!;
      turn(listener, "old-first-late-tool");
      const old = h.controller.frames[0];
      assert.ok(old);
      assert.equal(h.controller.current, undefined);
      assert.ok(h.chat.children.indexOf(old.group) < h.chat.children.indexOf(nextUser));
      h.chat.addChild(new Pi.ToolExecutionComponent("fixture_hold", "new-user-tool", {}, {}, undefined, h.mode.ui, process.cwd()));
      const current = h.controller.current!;
      current.group.setLayerExpanded(false);
      turn(listener, "old-second-late-tool");
      finishTool(listener, "old-first-late-tool", "readable delayed result");
      finishTool(listener, "old-second-late-tool");
      assert.equal(h.controller.current, current);
      assert.equal(current.group.counts.tools, 1);
      assert.equal(current.group.expanded, false);
      assert.equal(old.group.counts.tools, 2);
      old.group.setExpanded(true);
      assert.match(h.text(), /readable delayed result/);
      return completion;
    }, { forward: true });
  } finally { await h.cleanup(); }
});

test("joint AGY: manual parent close survives thinking and same-segment tool, while new segments open independently", async () => {
  const h = await harness();
  try {
    await h.loadNative(); await h.loadVisor(); h.user(); await h.dispatch("agent_start");
    await h.run(async (listener) => {
      await flushHost();
      turn(listener, "manual-first"); finishTool(listener, "manual-first");
      const group = h.controller.current!.group;
      assert.equal(group.expanded, true);
      await h.visor("close");
      listener.onUpdate({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Synthetic next thinking" } });
      await flushHost(); assert.equal(group.expanded, false);
      turn(listener, "manual-same-seg");
      await flushHost();
      assert.equal(group.expanded, false);
      finishTool(listener, "manual-same-seg"); assert.equal(group.expanded, false);
      await h.visor("toggle");
      assert.equal(group.expanded, true);
      agyText(listener, "Synthetic auto-closed Commentary"); await flushHost();
      assert.equal(group.expanded, false, "a new visible segment still folds immediately");
      turn(listener, "manual-third"); await flushHost();
      assert.equal(h.controller.frames.length, 2);
      const group2 = h.controller.frames[1].group;
      assert.equal(group2.expanded, true, "a new segment Run opens cleanly after Commentary");
      assert.equal((h.text().match(/Synthetic auto-closed Commentary/g) ?? []).length, 1);
      finishTool(listener, "manual-third");
      agyText(listener, "Synthetic final"); await flushHost(); assert.equal(group2.expanded, false);
      await h.visor("open");
      agyText(listener, " unchanged by a later delta"); await flushHost(); assert.equal(group2.expanded, true);
      return completion;
    }, { forward: true });
    await h.dispatch("agent_settled");
    const old = h.controller.frames[0].group;
    assert.equal(old.expanded, true);
    assert.match(h.text(), /Synthetic final unchanged by a later delta/);
    await h.visor("close");
    h.user(); await h.dispatch("agent_start");
    await h.run(async (listener) => {
      turn(listener, "manual-next-turn");
      assert.notEqual(h.controller.current!.group, old);
      assert.equal(h.controller.current!.group.expanded, true);
      assert.equal(old.expanded, false);
      finishTool(listener, "manual-next-turn"); return completion;
    }, { forward: true });
  } finally { await h.cleanup(); }
});

for (const legacy of [false, true]) test(`joint AGY ${legacy ? "legacy" : "v1"}: pending and in-progress Edit keep their running footer and bright dot`, async (t) => {
  const epoch = 1_700_000_200_000;
  let now = epoch;
  t.mock.method(Date, "now", () => now);
  const h = await harness();
  try {
    if (legacy) h.hideV1Channels();
    await h.loadNative(); await h.loadVisor(); h.user(); await h.dispatch("agent_start");
    await h.run(async (listener) => {
      const toolCallId = "agy-edit-status";
      listener.onUpdate({ sessionUpdate: "tool_call", toolCallId, name: "edit_file", kind: "edit",
        status: "pending", rawInput: { Path: "synthetic.txt" } });
      const view = h.controller.current!.group.entries[0];
      const check = (dot: "text" | "dim", footer: RegExp) => {
        const rows = view.render(80);
        assert.ok(rows[0].includes(h.mode.ui.theme.fg(dot, "●")));
        assert.equal(stripTerminalSequences(rows[0]).trim(), "● Edit(synthetic.txt)");
        assert.match(stripTerminalSequences(rows[1]).trim(), footer);
      };
      check("text", /^running$/);
      now = epoch + 5_000;
      check("text", /^running · 5s$/);
      listener.onUpdate({ sessionUpdate: "tool_call_update", toolCallId, status: "in_progress" });
      check("text", /^running · 5s$/);
      finishTool(listener, toolCallId);
      check("dim", /^Applied edit(?: · |$)/);
      return completion;
    });
  } finally { await h.cleanup(); }
});

function useNativeToolEvents(h: Awaited<ReturnType<typeof harness>>, edit?: ReturnType<typeof Pi.createEditToolDefinition>) {
  const original = h.mode.handleEvent;
  Object.assign(h.mode, {
    isInitialized: true, footer: { invalidate() {} }, programStatus: { handleEvent() {} }, session: { retryAttempt: 0 },
    settingsManager: { getShowImages: () => false, getImageWidthCells: () => 80, getShowCacheMissNotices: () => false, getNotices: () => ({}) },
    getMarkdownThemeWithSettings: () => undefined, getMarkdownTransformers: () => undefined,
    getRegisteredToolDefinition: (name: string) => name === "edit" ? edit : undefined,
    maybeSuggestBugReport() {}, maybeShowThinkingDropNotice() {}, maybeShowCacheMissNotice() {},
    handleEvent(event: Any) {
      if (["agent_start", "message_start", "message_update", "message_end", "tool_execution_start", "tool_execution_end"].includes(event.type)) {
        return InteractiveMode.prototype.handleEvent.call(this, event);
      }
      return original.call(this, event);
    },
    renderSessionItems: InteractiveMode.prototype.renderSessionItems,
  });
}

test("live Pi tools: streamed Edit waits on its own clock while Bash runs; terminal Edit keeps native diff and execution time", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: 1_700_000_200_000 });
  const h = await harness();
  try {
    await writeFile(join(h.ctx.cwd, "fixture.txt"), "before\nend\n");
    useNativeToolEvents(h, Pi.createEditToolDefinition(h.ctx.cwd));
    await h.loadVisor(); h.user(); await h.dispatch("agent_start");
    const paints: string[] = [];
    h.mode.ui.requestRender = () => { paints.push(h.chat.render(100).map(stripTerminalSequences).join("\n")); };
    const start = async (id: string, toolName: string, args: object) => h.dispatch("tool_execution_start", { toolCallId: id, toolName, args });
    const assertTool = (name: string, color: "text" | "dim", caption: string) => {
      const group = h.controller.current!.group;
      const rows = group.render(100);
      const i = rows.findIndex((row) => stripTerminalSequences(row).includes(`● ${name}`));
      assert.ok(i >= 0, `${name} must render inside the Run`);
      assert.ok(rows[i].includes(h.mode.ui.theme.fg(color, "●")), rows[i]);
      assert.equal(stripTerminalSequences(rows[i + 1]).replace(/^│\s*/, "").trimEnd(), caption);
    };
    await start("bash-direct", "bash", { command: "synthetic, not executed" });
    assertTool("Bash", "text", "running");
    assert.ok(paints.every((frame) => !frame.includes("pending")), "direct start never paints a pending frame");
    const message = p0Message();
    await h.dispatch("message_start", { message });
    const edit = { type: "toolCall", id: "edit-wait", name: "edit", arguments: {} };
    message.content.push(edit);
    await h.dispatch("message_update", { message, assistantMessageEvent: { type: "toolcall_start", contentIndex: 0 } });
    assertTool("Edit", "text", "pending · 0s");
    t.mock.timers.tick(999); assertTool("Edit", "text", "pending · 0s");
    edit.arguments = { path: "fixture.txt", edits: [{ oldText: "before", newText: "after" }] };
    await h.dispatch("message_update", { message, assistantMessageEvent: { type: "toolcall_delta", contentIndex: 0 } });
    await h.dispatch("message_end", { message: { ...message, stopReason: "toolUse" } }); // native setArgsComplete and preview
    const group = h.controller.current!.group;
    group.setLayerExpanded(false); group.render(100); group.setLayerExpanded(true);
    h.mode.pendingTools.get(edit.id).invalidate();
    const beforeTick = paints.length;
    t.mock.timers.tick(1);
    assert.ok(paints.slice(beforeTick).some((frame) => frame.includes("pending · 1s")), "shared timer actually repaints without deltas");
    assertTool("Edit", "text", "pending · 1s");
    assertTool("Bash", "text", "running · 1s");
    t.mock.timers.tick(4_000); assertTool("Edit", "text", "pending · 5s");
    assertTool("Bash", "text", "running · 5s");
    assert.equal(h.controller.frames.length, 1);
    await start(edit.id, "edit", edit.arguments);
    assertTool("Edit", "text", "running");
    t.mock.timers.tick(120);
    await h.dispatch("tool_execution_end", { toolCallId: edit.id, toolName: "edit", isError: false, durationMs: 120,
      result: { content: [{ type: "text", text: "Successfully replaced fixture" }], details: { diff: "-1 before\n+1 after" } } });
    const editComponent = group.children.find((component) => (component as Any).toolCallId === edit.id);
    assert.ok(editComponent instanceof Pi.ToolExecutionComponent);
    editComponent.setExpanded(true);
    assertTool("Edit", "dim", "Applied edit · 120ms");
    assert.match(h.text(), /-1 before/); assert.match(h.text(), /\+1 after/);
    assert.doesNotMatch(h.text(), /pending ·/);
  } finally { await h.cleanup(); }
});

test("live Pi tools: pre-start cancellation and native history do not invent durations", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: 1_700_000_200_000 });
  const h = await harness();
  try {
    useNativeToolEvents(h);
    await h.loadVisor(); h.user(); await h.dispatch("agent_start");
    const message = p0Message();
    await h.dispatch("message_start", { message });
    message.content.push({ type: "toolCall", id: "cancel-before-start", name: "edit", arguments: {} });
    await h.dispatch("message_update", { message, assistantMessageEvent: { type: "toolcall_start", contentIndex: 0 } });
    t.mock.timers.tick(5_000); assert.match(h.text(), /pending · 5s/);
    const aborted = { ...message, stopReason: "aborted" };
    await h.dispatch("message_end", { message: aborted });
    const checkCancelled = () => {
      const tool = h.controller.frames[0].group.entries.find((entry) => entry.kind === "tool");
      assert.ok(tool);
      const rows = tool.render(100);
      assert.ok(rows[0].includes(h.mode.ui.theme.fg("dim", "●")));
      assert.equal(stripTerminalSequences(rows[1]).trim(), "Cancelled");
    };
    checkCancelled();
    h.chat.clear();
    h.mode.renderSessionItems([h.branch.find((entry) => entry.message?.role === "user").message, aborted,
      p0Message([{ type: "toolCall", id: "history-unknown", name: "edit", arguments: {} }], "toolUse")]);
    checkCancelled();
    const unknown = h.controller.frames.flatMap((frame) => frame.group.entries)
      .find((entry) => (entry.component as Any).toolCallId === "history-unknown")!;
    t.mock.timers.tick(10_000);
    assert.equal(stripTerminalSequences(unknown.render(100)[1]).trim(), "pending", "no known real-time origin in history");
  } finally { await h.cleanup(); }
});

test("live Pi tools: delayed registration uses the original observation, not the first render", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_700_000_200_000 });
  const h = await harness();
  try {
    await h.loadVisor(); h.user(); await h.dispatch("agent_start");
    const call = { type: "toolCall", id: "mount-later", name: "bash", arguments: {} };
    const message = p0Message();
    await h.dispatch("message_start", { message });
    message.content.push(call); await h.dispatch("message_update", { message, assistantMessageEvent: { type: "toolcall_start", contentIndex: 0 } });
    assert.doesNotMatch(h.text(), /pending/);
    t.mock.timers.tick(2_200);
    await h.dispatch("message_end", { message: { ...message, stopReason: "toolUse" } }); // this harness mounts on end
    assert.match(h.text(), /pending · 2s/);
    assert.doesNotMatch(h.text(), /pending · 0s/);
  } finally { await h.cleanup(); }
});

test("joint AGY: native body folds with a tool pending, old updates stay closed, and a fresh call opens a new segment", async () => {
  const h = await harness();
  try {
    await h.loadNative(); await h.loadVisor(); h.user(); await h.dispatch("agent_start");
    await h.run(async (listener) => {
      turn(listener, "fold-old-agy");
      const frame = h.controller.frames[0];
      assert.ok(frame?.group.expanded);
      const body = p0Message([{ type: "text", text: "" }]);
      await h.dispatch("message_start", { message: body });
      body.content[0].text = "AGY intermediate prose";
      await h.dispatch("message_update", { message: body, assistantMessageEvent: { type: "text_delta", contentIndex: 0 } });
      assert.equal(frame.group.expanded, true, "keeps group open while in-flight tool is still running");
      assert.equal(frame.paused, false);
      finishTool(listener, "fold-old-agy");
      assert.equal(frame.group.expanded, false, "auto-collapses once the pending tool finishes");
      await h.dispatch("message_end", { message: body });
      assert.match(h.text(), /AGY intermediate prose/);
      turn(listener, "fold-new-agy");
      assert.equal(frame.group.counts.notes, 0);
      const latest = h.controller.frames.at(-1)!;
      assert.equal(latest.group.expanded, true);
      latest.group.setLayerExpanded(false);
      finishTool(listener, "fold-new-agy");
      assert.equal(latest.group.expanded, false);
      return completion;
    });
    await h.dispatch("agent_settled");
    assert.equal(h.controller.frames[0].group.expanded, false);
  } finally { await h.cleanup(); }
});

test("P0 joint: ordinary Pi toolUse, silent tool, stream and final body keep one clock and one Run-external summary", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 1_700_000_200_000 });
  const h = await harness();
  try {
    await h.loadNative(); await h.loadVisor(); h.user(); await h.dispatch("agent_start");
    const call = p0Message([{ type: "text", text: "synthetic intermediate" }, { type: "toolCall", id: "synth-pi-tool", name: "fixture_hold", arguments: {} }]);
    await h.dispatch("message_start", { message: call }); call.stopReason = "toolUse";
    await h.dispatch("message_end", { message: call });
    await h.dispatch("tool_execution_start", { toolCallId: "synth-pi-tool", toolName: "fixture_hold" });
    assert.equal(h.controller.frames.length, 1);
    t.mock.timers.tick(12_000); assert.match(h.workingText(), /Working · 12s/);
    assert.doesNotMatch(h.text(), /Completed · 12s/);
    await h.dispatch("tool_execution_end", { toolCallId: "synth-pi-tool", result: { content: [{ type: "text", text: "synthetic tool result" }] } });
    const answer = p0Message([{ type: "text", text: "synthetic final after tool" }]);
    await h.dispatch("message_start", { message: answer });
    await h.dispatch("message_update", { message: answer, assistantMessageEvent: { type: "text_delta", delta: "synthetic final after tool" } });
    assert.doesNotMatch(h.text(), /Completed · 12s/);
    answer.stopReason = "stop"; const original = JSON.stringify(answer);
    await h.dispatch("message_end", { message: answer });
    const persisted = JSON.stringify(h.branch.filter((e) => e.customType !== "pi-visor:turn-footer"));
    assert.match(h.workingText(), /Working · 12s/);
    await h.dispatch("agent_settled", { aborted: false });
    const endText = h.text(); assert.equal(h.workingText(), "");
    assert.equal((endText.match(/Completed · 12s/g) ?? []).length, 1);
    assert.ok(endText.indexOf("Completed · 12s") > endText.indexOf("synthetic final after tool"));
    assert.doesNotMatch(h.controller.frames[0].group.render(80).map(stripTerminalSequences).join("\n"), /Completed · 12s/, "end attachment is outside Run");
    t.mock.timers.tick(90_000); assert.equal(h.text(), endText, "all settled rendering is frozen");
    assert.equal(JSON.stringify(answer), original); assert.equal(JSON.stringify(h.branch.filter((e) => e.customType !== "pi-visor:turn-footer")), persisted);
    assert.equal(h.branch.filter((e) => e.customType === "pi-visor:turn-footer").length, 1);
    h.user(); await h.dispatch("agent_start");
    assert.equal(h.workingText(), "Waiting · 0s"); assert.match(h.text(), /Completed · 12s/, "previous footer is permanent");
  } finally { await h.cleanup(); }
});

for (const agy of [false, true]) test(`stage one response timeline: ${agy ? "AGY" : "Pi"}`, async (t) => {
  const at = 1_700_000_200_000;
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: at });
  const h = await harness();
  const samples: Record<string, unknown> = {};
  const tick = (ms: number) => t.mock.timers.tick(ms);
  const sample = (key: string) => { samples[key] = h.workingText(); };
  const run = (key: string) => {
    h.text(); const frame = h.controller.frames[0];
    assert.notEqual(frame.firstClockStart, undefined);
    samples[key] = [frame.firstClockStart! - at, frame.group.model.durationMs, frame.paused];
  };
  const body = async (text: string) => {
    const message = p0Message([{ type: "text", text }], "stop");
    await h.dispatch("message_start", { message });
    await h.dispatch("message_update", { message, assistantMessageEvent: { type: "text_delta", delta: text } });
    await h.dispatch("message_end", { message });
  };
  const tool = async (message: Any, id: string) => {
    message.content.push({ type: "toolCall", id, name: "fixture_hold", arguments: {} }); message.stopReason = "toolUse";
    await h.dispatch("message_end", { message });
    await h.dispatch("tool_execution_start", { toolCallId: id, toolName: "fixture_hold" });
  };
  const finishPi = (id: string) => h.dispatch("tool_execution_end", { toolCallId: id, result: { content: [{ type: "text", text: "synthetic result" }] } });
  try {
    if (agy) await h.loadNative();
    await h.loadVisor(); h.user(); await h.dispatch("agent_start"); sample("0s");
    if (agy) {
      await h.run(async (listener) => {
        tick(4_000);
        listener.onUpdate({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: " " } });
        // Native publishes its public phase synchronously; the Pi stream arrives on the next turn.
        assert.equal(h.workingText(), "Waiting · 4s", "claimed AGY phase alone does not start the clock");
        await flushHost(); sample("4s"); samples.thought = /Thinking/.test(h.text());
        tick(8_000);
        listener.onUpdate({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "synthetic thought" } });
        await flushHost(); sample("12s"); tick(6_000);
        turn(listener, "stage-one-first"); await flushHost(); run("18s Run");
        tick(8_000); finishTool(listener, "stage-one-first"); await flushHost();
        agyText(listener, "synthetic intermediate"); await flushHost(); run("26s Run");
        tick(4_000); turn(listener, "stage-one-second"); await flushHost(); run("30s Run");
        tick(2_000); finishTool(listener, "stage-one-second"); await flushHost();
        agyText(listener, "synthetic final"); await flushHost(); run("32s Run"); tick(2_000);
        return completion;
      }, { forward: true });
    } else {
      const message = p0Message(); await h.dispatch("message_start", { message }); tick(4_000);
      message.content.push({ type: "thinking", thinking: "" });
      await h.dispatch("message_update", { message: { ...message }, assistantMessageEvent: { type: "thinking_start", contentIndex: 0 } });
      sample("4s"); samples.thought = /Thinking/.test(h.text()); tick(8_000);
      message.content[0].thinking = "synthetic thought";
      await h.dispatch("message_update", { message: { ...message }, assistantMessageEvent: { type: "thinking_delta", delta: "synthetic thought", contentIndex: 0 } });
      sample("12s"); tick(6_000); await tool(message, "stage-one-first"); run("18s Run");
      tick(8_000); await finishPi("stage-one-first"); await body("synthetic intermediate"); run("26s Run");
      tick(4_000); const next = p0Message(); await h.dispatch("message_start", { message: next }); await tool(next, "stage-one-second"); run("30s Run");
      tick(2_000); await finishPi("stage-one-second"); await body("synthetic final"); run("32s Run"); tick(2_000);
    }
    await h.dispatch("agent_settled");
    samples.footer = h.text().match(/Completed · \d+s/)?.[0];
    t.diagnostic(JSON.stringify(samples));
    assert.deepEqual(samples, { "0s": "Waiting · 0s", "4s": "Working · 4s", thought: true, "12s": "Working · 12s",
      "18s Run": [18000, 0, false], "26s Run": [18000, 8000, true],
      "30s Run": [18000, 8000, true], "32s Run": [18000, 8000, true], footer: "Completed · 34s" });
  } finally { await h.cleanup(); }
});

test("stage one: real Pi agent loop and offline Faux keep response and settlement across replaced arrays", async (t) => {
  const at = 1_700_000_200_000;
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: at });
  const h = await harness();
  const faux = registerFauxProvider({ tokensPerSecond: 0.5, tokenSize: { min: 50, max: 50 } });
  const samples: Record<string, unknown> = {};
  let start: AssistantMessage | undefined, partial: AssistantMessage | undefined;
  try {
    await h.loadVisor(); h.user();
    faux.setResponses([fauxAssistantMessage([fauxThinking("synthetic thought"), fauxText("synthetic answer")], { timestamp: at })]);
    await runAgentLoop([{ role: "user", content: "synthetic request", timestamp: at }], { messages: [], tools: [] }, {
      model: faux.getModel(), convertToLlm: (messages) => messages as Message[],
    }, async (event) => {
      if (event.type === "agent_start") {
        await h.dispatch(event.type, event); samples.submitted = h.workingText();
      } else if (event.type === "message_start" && event.message.role === "assistant") {
        start = event.message;
        await h.dispatch(event.type, event);
      } else if (event.type === "message_update" && event.message.role === "assistant") {
        const ev = event.assistantMessageEvent;
        if (ev.type === "thinking_start") {
          t.mock.timers.tick(4_000);
          assert.notEqual(event.message, start);
          assert.notEqual(event.message.content, start?.content, "Faux really replaced its array");
          assert.equal(event.message.content[0]?.type === "thinking" && event.message.content[0].thinking, "");
        }
        partial = event.message;
        await h.dispatch(event.type, event);
        if (ev.type === "thinking_start") {
          samples.thinkingStart = h.workingText(); samples.thinking = /\bThinking\b/.test(h.text());
          t.mock.timers.tick(8_000);
        }
        if (ev.type === "thinking_delta") samples.thinkingDelta = h.workingText();
        if (ev.type === "text_start") t.mock.timers.tick(14_000);
        if (ev.type === "text_delta") samples.textDelta = h.workingText();
      } else if (event.type === "message_end" && event.message.role === "assistant") {
        assert.notEqual(event.message.content, partial?.content, "Faux returned its separate final array");
        await h.dispatch(event.type, event);
      }
    }, undefined, streamSimple);
    assert.equal(faux.state.callCount, 1);
    t.mock.timers.tick(8_000);
    await h.dispatch("agent_settled");
    samples.footer = h.text().match(/Completed(?: · \d+s)?/)?.[0];
    t.diagnostic(JSON.stringify(samples));
    assert.deepEqual(samples, { submitted: "Waiting · 0s", thinkingStart: "Waiting · 4s", thinking: true,
      thinkingDelta: "Working · 12s", textDelta: "Working · 26s", footer: "Completed · 34s" });
  } finally { faux.unregister(); await h.cleanup(); }
});

for (const [scenario, label] of [
  ["displayed", "hands the displayed Thought anchor to the final message"],
  ["removed", "with a simulated removal in the final message"],
  ["unpainted", "does not reserve an empty start the host never rendered"],
]) test(`stage two: real Faux success ${label}`, async (t) => {
  const at = 1_700_000_200_000;
  t.mock.timers.enable({ apis: ["Date"], now: at });
  const h = await harness();
  const faux = registerFauxProvider({ tokensPerSecond: 0, tokenSize: { min: 50, max: 50 } });
  const samples: Record<string, string[]> = {};
  let owner: Pi.AssistantMessageComponent | undefined, latest: AssistantMessage | undefined;
  const rows = (component: Pi.AssistantMessageComponent) => component.render(100).map((line) => stripTerminalSequences(line).trimEnd());
  try {
    await h.loadVisor(); h.user();
    faux.setResponses([fauxAssistantMessage([fauxThinking(""), fauxText("Body A."), fauxThinking("plan"), fauxText("Body B.")], { timestamp: at })]);
    await runAgentLoop([{ role: "user", content: "synthetic request", timestamp: at }], { messages: [], tools: [] }, {
      model: faux.getModel(), convertToLlm: (messages) => messages as Message[],
    }, async (event) => {
      if (event.type === "agent_start") await h.dispatch(event.type, event);
      else if (event.type === "message_start" && event.message.role === "assistant") {
        await h.dispatch(event.type, event);
        owner = h.mode.streamingComponent;
        assert.ok(owner instanceof Pi.AssistantMessageComponent);
      } else if (event.type === "message_update" && event.message.role === "assistant") {
        assert.ok(owner); assert.equal(h.mode.streamingComponent, owner);
        latest = event.message;
        const ev = event.assistantMessageEvent;
        if (ev.type === "thinking_end" && ev.contentIndex === 2) t.mock.timers.tick(1_000);
        await h.dispatch(event.type, event);
        if (ev.type === "thinking_start" && ev.contentIndex === 0) {
          assert.deepEqual(event.message.content, [fauxThinking("")]);
          if (scenario !== "unpainted") samples.empty = rows(owner);
        }
        if (ev.type === "text_end" && ev.contentIndex === 3) samples.lastStream = rows(owner);
      } else if (event.type === "message_end" && event.message.role === "assistant") {
        assert.ok(owner && latest); assert.equal(h.mode.streamingComponent, owner);
        assert.equal(event.message.stopReason, "stop");
        assert.notEqual(event.message, latest, "Faux returned a different final message");
        assert.notEqual(event.message.content, latest.content, "Faux returned a different content array");
        assert.equal(event.message.content[0]?.type, "thinking");
        // Only the deletion case alters the delivered final payload. The success
        // regression uses the exact message and array emitted by the agent loop.
        const finalMessage = scenario === "removed" ? { ...event.message, content: event.message.content.slice(1) } : event.message;
        await h.dispatch(event.type, { ...event, message: finalMessage });
        assert.ok(h.mode.chatContainer.children.includes(owner), "the native owner is still mounted");
        samples.messageEnd = rows(owner);
        owner.invalidate(); samples.repaint = rows(owner);
        samples.history = rows(new Pi.AssistantMessageComponent(finalMessage, false, undefined, undefined, h.mode.outputPad));
      }
    }, undefined, streamSimple);
    assert.equal(faux.state.callCount, 1);
    t.diagnostic(JSON.stringify(samples));
    const thought = "  ● Thought · 1s · ~1 out";
    const displayed = ["", thought, "", "  Body A.", "  Body B."];
    const historical = ["", "  Body A.", "", thought, "", "  Body B."];
    const ended = scenario === "displayed" ? displayed : historical;
    assert.deepEqual(samples, { ...(scenario !== "unpainted" ? { empty: ["", "  ● Thinking · 0s"] } : {}),
      lastStream: scenario === "unpainted" ? historical : displayed, messageEnd: ended, repaint: ended, history: historical });
  } finally { faux.unregister(); await h.cleanup(); }
});

for (const afterDelta of [false, true]) test(`stage one: real Faux abort ${afterDelta ? "after" : "before"} first content freezes native Thought at message_end`, async (t) => {
  const at = 1_700_000_200_000;
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: at });
  const h = await harness();
  const faux = registerFauxProvider({ tokensPerSecond: 1, tokenSize: { min: 6, max: 6 } });
  const abort = new AbortController();
  let start: AssistantMessage | undefined, latest: AssistantMessage | undefined;
  let deltas = 0, atEnd: string | undefined;
  let owner: Pi.AssistantMessageComponent | undefined;
  const renderThought = () => owner!.render(100).map(stripTerminalSequences).find((line) => /\b(?:Thinking|Thought)\b/.test(line))?.trim();
  try {
    await h.loadVisor(); h.user();
    // Faux's first 24-character chunk waits 6s; its 1-character remainder waits 1s.
    faux.setResponses([fauxAssistantMessage(fauxThinking("x".repeat(25)), { timestamp: at })]);
    await runAgentLoop([{ role: "user", content: "synthetic request", timestamp: at }], { messages: [], tools: [] }, {
      model: faux.getModel(), convertToLlm: (messages) => messages as Message[],
    }, async (event) => {
      if (event.type === "agent_start") await h.dispatch(event.type, event);
      if (event.type === "message_start" && event.message.role === "assistant") {
        start = event.message;
        await h.dispatch(event.type, event);
        owner = h.mode.streamingComponent;
        assert.ok(owner instanceof Pi.AssistantMessageComponent);
      } else if (event.type === "message_update" && event.message.role === "assistant") {
        latest = event.message;
        const ev = event.assistantMessageEvent;
        if (ev.type === "thinking_start") {
          t.mock.timers.tick(4_000);
          assert.notEqual(latest.content, start?.content);
          await h.dispatch(event.type, event);
          assert.match(renderThought() ?? "", /\bThinking\b/);
          assert.equal(h.workingText(), "Waiting · 4s");
          t.mock.timers.tick(afterDelta ? 8_000 : 11_000);
          if (!afterDelta) abort.abort();
        } else if (ev.type === "thinking_delta") {
          deltas++;
          assert.equal(Date.now(), at + 12_000);
          await h.dispatch(event.type, event);
          assert.equal(h.workingText(), "Working · 12s");
          t.mock.timers.tick(3_000);
          abort.abort();
        } else await h.dispatch(event.type, event);
      } else if (event.type === "message_end" && event.message.role === "assistant") {
        assert.equal(event.message.stopReason, "aborted");
        assert.equal(event.message.timestamp, at + 15_000);
        assert.notEqual(event.message.timestamp, latest?.timestamp);
        assert.equal(event.message.content, latest?.content, "Faux reuses only the latest partial array on abort");
        await h.dispatch(event.type, event);
        atEnd = renderThought(); // Before agent_settled: the message end itself must have frozen this.
      }
    }, abort.signal, streamSimple);
    assert.equal(deltas, afterDelta ? 1 : 0);
    await h.dispatch("agent_settled", { aborted: true });
    const footer = h.text().split("\n").find((line) => /\bCancelled\b/.test(line))?.trim();
    t.mock.timers.tick(15_000);
    const afterRepaint = renderThought();
    t.diagnostic(JSON.stringify({ atEnd, afterRepaint, footer }));
    assert.match(atEnd ?? "", /\bThought · 11s\b/);
    assert.equal(afterRepaint, atEnd);
    assert.doesNotMatch(h.text(), /\bThinking\b/);
    assert.equal(footer, "Cancelled · 15s");
  } finally { faux.unregister(); await h.cleanup(); }
});

test("stage one: unclaimed Native keeps Working ownership through real ACP thinking events", async () => {
  const h = await harness();
  try {
    await h.loadNative(); h.setFault("claim"); await h.loadVisor(); await h.selectAgy();
    assert.equal(h.ctx.model.api, "agy-native");
    h.user(); const before = h.visorWorking.length;
    await h.dispatch("agent_start");
    const events = await h.run(async (listener) => {
      listener.onUpdate({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: " " } });
      await flushHost();
      listener.onUpdate({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "synthetic fallback thought" } });
      agyText(listener, "synthetic fallback body"); return completion;
    }, { forward: true });
    assert.ok(events.some((event: Any) => event.type === "thinking_start"));
    await h.dispatch("agent_settled");
    assert.equal(h.visorWorking.length, before);
    assert.ok(h.working.some((label) => !!label));
  } finally { await h.cleanup(); }
});

test("stage one: cancelling after empty thinking_start persists the elapsed footer without a Run", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 1_700_000_200_000 });
  const h = await harness();
  try {
    await h.loadVisor(); h.user(); await h.dispatch("agent_start");
    const message = p0Message(); await h.dispatch("message_start", { message });
    t.mock.timers.tick(4_000); message.content.push({ type: "thinking", thinking: "" });
    await h.dispatch("message_update", { message: { ...message }, assistantMessageEvent: { type: "thinking_start", contentIndex: 0 } });
    t.mock.timers.tick(6_000); message.stopReason = "aborted";
    await h.dispatch("message_end", { message }); await h.dispatch("agent_settled", { aborted: true });
    assert.match(h.text(), /Cancelled · 10s/);
    assert.equal(h.branch.find((e) => e.customType === "pi-visor:turn-footer")?.data.durationMs, 10_000);
    assert.equal(h.controller.frames.length, 0);
    t.mock.timers.tick(3_000); assert.match(h.text(), /Cancelled · 10s/);
  } finally { await h.cleanup(); }
});

for (const agy of [false, true]) test(`Run excludes Waiting: ${agy ? "AGY" : "Pi"} first tool at +18s`, async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 1_700_000_200_000 });
  const h = await harness();
  try {
    await h.loadNative(); await h.loadVisor(); h.user(); await h.dispatch("agent_start");
    const placeholder = p0Message();
    await h.dispatch("message_start", { message: placeholder });
    await h.dispatch("message_update", { message: placeholder, assistantMessageEvent: { type: "thinking_start", contentIndex: 0, delta: "" } });
    const beforeTool = () => {
      t.mock.timers.tick(18_000);
      assert.equal(h.workingText(), "Waiting · 18s");
      assert.equal(h.controller.frames.length, 0);
    };
    const body = async () => {
      const answer = p0Message([{ type: "text", text: "synthetic body after waiting" }], "stop");
      await h.dispatch("message_start", { message: answer });
      await h.dispatch("message_update", { message: answer, assistantMessageEvent: { type: "text_delta", delta: "synthetic body after waiting" } });
      await h.dispatch("message_end", { message: answer });
    };
    const runDuration = () => { h.text(); return h.controller.frames[0].group.model.durationMs; };
    if (agy) {
      await h.run(async (listener) => {
        beforeTool(); turn(listener, "clock-agy-tool"); await flushHost();
        t.mock.timers.tick(8_000); finishTool(listener, "clock-agy-tool"); await flushHost();
        agyText(listener, "synthetic AGY body after waiting"); await flushHost();
        assert.equal(runDuration(), 8_000);
        assert.equal(h.controller.frames[0].paused, true);
        t.mock.timers.tick(8_000);
        assert.equal(runDuration(), 8_000);
        return completion;
      }, { forward: true });
    } else {
      beforeTool();
      placeholder.content = [{ type: "toolCall", id: "clock-pi-tool", name: "fixture_hold", arguments: {} }];
      placeholder.stopReason = "toolUse";
      await h.dispatch("message_end", { message: placeholder });
      await h.dispatch("tool_execution_start", { toolCallId: "clock-pi-tool", toolName: "fixture_hold" });
      t.mock.timers.tick(8_000);
      await h.dispatch("tool_execution_end", { toolCallId: "clock-pi-tool", result: { content: [{ type: "text", text: "done" }] } });
      await body();
      assert.equal(h.controller.frames[0].paused, true);
      t.mock.timers.tick(8_000);
    }
    await h.dispatch("agent_settled", { aborted: false });
    assert.equal(runDuration(), 8_000);
    assert.match(h.controller.frames[0].group.render(80).map(stripTerminalSequences).join("\n"), /● 1 tool · 8s/);
    assert.match(h.text(), /Completed · 34s/);
  } finally { await h.cleanup(); }
});

test("Run clock: AGY keeps its later tool start after thinking and isolates segmented Runs", async (t) => {
  const at = 1_700_000_200_000;
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: at });
  const h = await harness();
  try {
    await h.loadNative(); await h.loadVisor(); h.user(); await h.dispatch("agent_start");
    const events = await h.run(async (listener) => {
      t.mock.timers.tick(7_000);
      listener.onUpdate({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "synthetic thought before Run" } });
      await flushHost();
      assert.match(h.workingText(), /Working · 7s/);
      t.mock.timers.tick(11_000);
      turn(listener, "agy-run-first"); await flushHost();
      const frame = h.controller.frames[0];
      assert.equal(frame.firstClockStart, at + 18_000);
      t.mock.timers.tick(8_000);
      finishTool(listener, "agy-run-first"); await flushHost();
      agyText(listener, "synthetic prose before continuation"); await flushHost();
      assert.equal(frame.paused, true);
      t.mock.timers.tick(9_000); h.text();
      assert.equal(frame.group.model.durationMs, 8_000);
      turn(listener, "agy-run-second"); await flushHost();
      assert.equal(h.controller.frames.length, 2);
      const frame2 = h.controller.frames[1];
      assert.equal(frame2.paused, false);
      t.mock.timers.tick(2_000);
      finishTool(listener, "agy-run-second"); await flushHost();
      agyText(listener, "synthetic final prose after continuation"); await flushHost();
      assert.equal(frame2.paused, true);
      assert.equal(frame.group.model.durationMs, 8_000);
      assert.equal(frame2.group.model.durationMs, 2_000);
      return completion;
    }, { forward: true, allowError: true });
    assert.equal(events.at(-1)?.type, "done", JSON.stringify(events.at(-1)));
    await h.dispatch("agent_settled");
    assert.match(h.text(), /Completed · 37s/);
  } finally { await h.cleanup(); }
});

for (const agy of [false, true]) test(`Run clock keeps ticking smoothly between fast tools (${agy ? "AGY" : "Pi"})`, async (t) => {
  const at = 1_700_000_200_000;
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: at });
  const h = await harness();
  try {
    if (agy) await h.loadNative();
    await h.loadVisor(); h.user(); await h.dispatch("agent_start");
    const runDuration = () => { h.text(); return h.controller.frames[0].group.model.durationMs; };
    if (agy) {
      await h.run(async (listener) => {
        turn(listener, "smooth-agy-1"); await flushHost();
        t.mock.timers.tick(1_000);
        finishTool(listener, "smooth-agy-1"); await flushHost();
        const frame = h.controller.frames[0];
        assert.equal(frame.live, true);
        assert.equal(frame.paused, false);
        assert.equal(runDuration(), 1_000);
        // Idle thinking gap between tools: timer keeps ticking instead of freezing.
        t.mock.timers.tick(10_000);
        assert.equal(runDuration(), 11_000);
        assert.equal(frame.paused, false);
        turn(listener, "smooth-agy-2"); await flushHost();
        t.mock.timers.tick(2_000);
        finishTool(listener, "smooth-agy-2"); await flushHost();
        assert.equal(runDuration(), 13_000);
        agyText(listener, "synthetic final prose"); await flushHost();
        assert.equal(frame.paused, true);
        assert.equal(frame.live, false);
        t.mock.timers.tick(9_000);
        assert.equal(runDuration(), 13_000);
        return completion;
      }, { forward: true });
    } else {
      const m1 = p0Message([{ type: "toolCall", id: "smooth-pi-1", name: "fixture_hold", arguments: {} }], "toolUse");
      await h.dispatch("message_start", { message: m1 });
      await h.dispatch("message_end", { message: m1 });
      await h.dispatch("tool_execution_start", { toolCallId: "smooth-pi-1", toolName: "fixture_hold" });
      t.mock.timers.tick(1_000);
      await h.dispatch("tool_execution_end", { toolCallId: "smooth-pi-1", result: { content: [{ type: "text", text: "ok" }] } });
      const frame = h.controller.frames[0];
      assert.equal(frame.live, true);
      assert.equal(frame.paused, false);
      assert.equal(runDuration(), 1_000);
      // Idle thinking gap between tools: timer keeps ticking instead of freezing.
      t.mock.timers.tick(10_000);
      assert.equal(runDuration(), 11_000);
      assert.equal(frame.paused, false);
      const m2 = p0Message([{ type: "toolCall", id: "smooth-pi-2", name: "fixture_hold", arguments: {} }], "toolUse");
      await h.dispatch("message_start", { message: m2 });
      await h.dispatch("message_end", { message: m2 });
      await h.dispatch("tool_execution_start", { toolCallId: "smooth-pi-2", toolName: "fixture_hold" });
      t.mock.timers.tick(2_000);
      await h.dispatch("tool_execution_end", { toolCallId: "smooth-pi-2", result: { content: [{ type: "text", text: "ok" }] } });
      assert.equal(runDuration(), 13_000);
      const answer = p0Message([{ type: "text", text: "synthetic final prose" }], "stop");
      await h.dispatch("message_start", { message: answer });
      await h.dispatch("message_update", { message: answer, assistantMessageEvent: { type: "text_delta", delta: "synthetic final prose" } });
      await h.dispatch("message_end", { message: answer });
      assert.equal(frame.paused, true);
      assert.equal(frame.live, false);
      t.mock.timers.tick(9_000);
      assert.equal(runDuration(), 13_000);
    }
    await h.dispatch("agent_settled");
    assert.equal(runDuration(), 13_000);
  } finally { await h.cleanup(); }
});

for (const variant of ["thinking on placeholder", "later Pi mount", "no lifecycle response"] as const) {
  test(`Run clock retains the reliable start: ${variant}`, async (t) => {
    const start = 1_700_000_200_000;
    t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: start });
    const h = await harness();
    try {
      await h.loadVisor(); h.user();
      if (variant === "no lifecycle response") await h.mode.handleEvent({ type: "agent_start" });
      else await h.dispatch("agent_start");
      let message = p0Message();
      await h.dispatch("message_start", { message });
      t.mock.timers.tick(7_000);
      message.content = [{ type: "thinking", thinking: "synthetic early thought" }];
      await h.dispatch("message_update", { message, assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "synthetic early thought" } });
      t.mock.timers.tick(5_000);
      if (variant === "later Pi mount") {
        await h.dispatch("message_end", { message });
        message = p0Message(); await h.dispatch("message_start", { message });
      }
      t.mock.timers.tick(6_000);
      message.content.push({ type: "toolCall", id: "run-start-variant", name: "fixture_hold", arguments: {} });
      message.stopReason = "toolUse";
      await h.dispatch("message_end", { message });
      await h.dispatch("tool_execution_start", { toolCallId: "run-start-variant", toolName: "fixture_hold" });
      const frame = h.controller.frames[0];
      const expected = start + 18_000;
      assert.equal(frame.firstClockStart, expected);
      t.mock.timers.tick(2_000); h.text();
      assert.equal(frame.group.model.durationMs, Date.now() - expected);
      assert.equal(frame.firstClockStart, expected);
    } finally { await h.cleanup(); }
  });
}

for (const [outcome, aborted, label] of [["error", false, "Failed"], ["aborted", true, "Cancelled"]] as const) {
  test(`P0 joint: ${label} before any response has a terminal attachment, not a fake answer or old answer suffix`, async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 1_700_000_300_000 });
    const h = await harness();
    try {
      await h.loadNative(); await h.loadVisor();
      const previous = p0Message([{ type: "text", text: "synthetic previous answer" }], "stop");
      h.mode.addMessageToChat(previous); const oldComponent = h.chat.children.at(-1)!;
      h.user(); await h.dispatch("agent_start");
      const placeholder = p0Message();
      await h.dispatch("message_start", { message: placeholder });
      await h.dispatch("message_update", { message: placeholder, assistantMessageEvent: { type: "thinking_start", delta: "" } });
      t.mock.timers.tick(10_000);
      assert.equal(h.workingText(), "Waiting · 10s");
      h.chat.addChild(new Text(`synthetic current ${label} terminal content`, 0, 0));
      const persisted = JSON.stringify(h.branch);
      await h.dispatch("agent_before_settle", { outcome, continue: false });
      await h.dispatch("agent_settled", { aborted });
      assert.equal(h.workingText(), ""); assert.equal(h.text().split("\n").at(-1)?.trim(), `${label} · 10s`);
      assert.ok(h.text().indexOf(label) >= 0);
      assert.doesNotMatch(oldComponent.render(80).map(stripTerminalSequences).join("\n"), new RegExp(label));
      assert.equal(h.controller.frames.length, 0); assert.equal(JSON.stringify(h.branch.filter((e) => e.customType !== "pi-visor:turn-footer")), persisted);
      assert.equal(h.branch.filter((e) => e.customType === "pi-visor:turn-footer").length, 1);
      const frozen = h.text(); t.mock.timers.tick(80_000); await h.dispatch("agent_settled", { aborted });
      assert.equal(h.text(), frozen);
    } finally { await h.cleanup(); }
  });
}

test("P0 joint: actual AGY no-tool thinking/body stream has no empty Run or premature completion", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 1_700_000_400_000 });
  const h = await harness(); let release!: () => void;
  try {
    await h.loadNative(); await h.loadVisor(); h.user(); await h.dispatch("agent_start");
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const running = h.run(async (listener) => {
      listener.onUpdate({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "synthetic thought" } });
      await gate;
      listener.onUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "synthetic text-only AGY answer" } });
      return completion;
    }, { forward: true });
    await flushHost(); assert.match(h.workingText(), /Working · 0s/);
    t.mock.timers.tick(72_000); assert.match(h.workingText(), /Working · 1m 12s/);
    assert.doesNotMatch(h.text(), /Completed/); release(); await running;
    assert.match(h.workingText(), /Working · 1m 12s/); assert.doesNotMatch(h.text(), /Completed/);
    await h.dispatch("agent_settled", { aborted: false });
    assert.equal(h.workingText(), ""); assert.equal(h.controller.frames.length, 0);
    assert.equal((h.text().match(/Completed · 1m 12s/g) ?? []).length, 1);
    assert.ok(h.text().indexOf("Completed · 1m 12s") > h.text().indexOf("synthetic text-only AGY answer"));
  } finally { release?.(); await h.cleanup(); }
});

test("P0 joint: actual AGY transport failure before model response stays untimed and never reports Completed", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 1_700_000_500_000 });
  const h = await harness();
  try {
    await h.loadNative(); await h.loadVisor(); h.user(); await h.dispatch("agent_start");
    await h.run(async () => { throw new Error("synthetic provider failure"); }, { forward: true, allowError: true });
    assert.equal(h.connections.at(-1)!.events.at(-1)!.request.outcome, "failed");
    assert.equal(h.workingText(), "Waiting · 0s"); assert.doesNotMatch(h.text(), /Completed/);
    await h.dispatch("agent_settled", { aborted: false });
    assert.equal(h.workingText(), ""); assert.equal(h.text().split("\n").at(-1)?.trim(), "Failed · 0ms");
    assert.equal(h.controller.frames.length, 0); assert.doesNotMatch(h.text(), /Completed/);
  } finally { await h.cleanup(); }
});

test("P0 joint: two actual AGY provider requests share one outer first-response clock and settle once", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 1_700_000_600_000 });
  const h = await harness();
  try {
    await h.loadNative(); await h.loadVisor(); h.user(); await h.dispatch("agent_start");
    await h.run(async (listener) => { turn(listener, "first-provider-tool"); finishTool(listener, "first-provider-tool"); return completion; }, { forward: true });
    const first = h.connections.at(-1)!.events.at(-1)!.request;
    assert.match(h.workingText(), /Working · 0s/); t.mock.timers.tick(5000);
    await h.run(async (listener) => {
      assert.match(h.workingText(), /Working · 5s/, "the next provider starts without resetting the outer clock");
      listener.onUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "synthetic second-provider final answer" } });
      return completion;
    }, { forward: true });
    assert.notEqual(h.connections.at(-1)!.events.at(-1)!.request.requestId, first.requestId);
    assert.match(h.workingText(), /Working · 5s/); assert.doesNotMatch(h.text(), /Completed · 5s/);
    await h.dispatch("agent_settled", { aborted: false });
    assert.equal(h.workingText(), ""); assert.equal((h.text().match(/Completed · 5s/g) ?? []).length, 1);
  } finally { await h.cleanup(); }
});

for (const [outcome, label] of [["error", "Failed"], ["aborted", "Cancelled"]] as const) {
  test(`P0 review joint: real AGY provider success followed by outer ${outcome} renders ${label}`, async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 1_700_001_000_000 });
    const h = await harness();
    try {
      await h.loadNative(); await h.loadVisor(); h.user(); await h.dispatch("agent_start");
      await h.run(async (listener) => { listener.onUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "synthetic provider answer" } }); return completion; }, { forward: true });
      assert.equal(h.connections.at(-1)!.events.at(-1)!.request.outcome, "completed");
      t.mock.timers.tick(7000);
      await h.dispatch("agent_before_settle", { outcome, continue: false });
      assert.doesNotMatch(h.text(), new RegExp(`${label} · 7s`), "boundary decision alone is not whole-loop settlement");
      await h.dispatch("agent_settled", { aborted: false });
      assert.equal(h.workingText(), ""); assert.equal((h.text().match(new RegExp(`${label} · 7s`, "g")) ?? []).length, 1);
      assert.doesNotMatch(h.text(), /Completed · 7s/);
      const frozen = h.text(); t.mock.timers.tick(9000); await h.dispatch("agent_settled", { aborted: false });
      assert.equal(h.text(), frozen);
    } finally { await h.cleanup(); }
  });
}

test("P0 review joint: real Native failure is not replaced by generic Pi completed boundary", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 1_700_001_100_000 });
  const h = await harness();
  try {
    await h.loadNative(); await h.loadVisor(); h.user(); await h.dispatch("agent_start");
    await h.run(async () => { throw new Error("synthetic precise Native failure"); }, { forward: true, allowError: true });
    assert.equal(h.connections.at(-1)!.events.at(-1)!.request.outcome, "failed");
    await h.dispatch("agent_before_settle", { outcome: "completed", continue: false });
    await h.dispatch("agent_settled", { aborted: false });
    assert.equal(h.workingText(), ""); assert.equal(h.text().split("\n").at(-1)?.trim(), "Failed · 0ms");
    assert.doesNotMatch(h.text(), /Completed/);
  } finally { await h.cleanup(); }
});

test("P0 review joint: explicit continuation clears old Native/outer failure candidates, preserving the outer clock", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 1_700_001_200_000 });
  const h = await harness();
  try {
    await h.loadNative(); await h.loadVisor(); h.user(); await h.dispatch("agent_start");
    await h.run(async (listener) => { turn(listener); finishTool(listener); throw new Error("synthetic recoverable provider failure"); }, { forward: true, allowError: true });
    assert.equal(h.connections.at(-1)!.events.at(-1)!.request.outcome, "failed");
    await h.dispatch("agent_before_settle", { outcome: "error", continue: false });
    await h.dispatch("agent_before_settle", { outcome: "error", continue: true });
    assert.match(h.workingText(), /Working · 0s/);
    await h.selectPi(); t.mock.timers.tick(3000);
    const message = p0Message([{ type: "text", text: "synthetic continued final answer" }]);
    await h.dispatch("message_start", { message }); t.mock.timers.tick(7000);
    message.stopReason = "stop"; await h.dispatch("message_end", { message });
    await h.dispatch("agent_settled", { aborted: false });
    assert.equal(h.workingText(), ""); assert.equal((h.text().match(/Completed · 10s/g) ?? []).length, 1);
    assert.doesNotMatch(h.text(), /Failed · 10s/);
  } finally { await h.cleanup(); }
});

test("P0 review joint: subsequent real provider message start clears an earlier observed outer error candidate", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 1_700_001_300_000 });
  const h = await harness();
  try {
    await h.loadNative(); await h.loadVisor(); h.user(); await h.dispatch("agent_start");
    await h.run(undefined, { forward: true });
    await h.dispatch("agent_before_settle", { outcome: "error", continue: false });
    t.mock.timers.tick(6000);
    await h.run(async (listener) => { listener.onUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "synthetic later boundary continuation" } }); return completion; }, { forward: true });
    await h.dispatch("agent_settled", { aborted: false });
    assert.equal(h.workingText(), ""); assert.equal((h.text().match(/Completed · 6s/g) ?? []).length, 1);
    assert.doesNotMatch(h.text(), /Failed · 6s/);
  } finally { await h.cleanup(); }
});

test("P0 joint: active reload removes the old widget/timers/attachments and closed callbacks cannot resurrect them", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 1_700_000_700_000 });
  const h = await harness();
  try {
    await h.loadNative(); await h.loadVisor(); h.user(); await h.dispatch("agent_start");
    await h.run(undefined, { forward: true }); const old = h.connections.at(-1)!;
    assert.match(h.workingText(), /Working/); await h.unload("visor");
    assert.equal(h.workingText(), ""); const writes = h.visorWorking.length;
    t.mock.timers.tick(30_000); assert.equal(h.visorWorking.length, writes);
    await h.loadVisor();
    const late = old.events.at(-1)!; old.deliver({ ...late, sequence: late.sequence + 100, request: { ...late.request, revision: late.request.revision + 1, outcome: "running", phase: "writing" } });
    t.mock.timers.tick(30_000); assert.equal(h.workingText(), "");
    assert.doesNotMatch(h.text(), /Completed · 30s|Completed · 1m/);
  } finally { await h.cleanup(); }
});

test("P0 joint: actual old AGY transport completion updates its old Run, never the new ordinary Pi widget/outcome", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 1_700_000_800_000 });
  const h = await harness(); const entered = deferred(), release = deferred(); let oldRun: Promise<Any> | undefined;
  try {
    await h.loadNative(); await h.loadVisor(); h.user("p0-old-user"); await h.dispatch("agent_start");
    await h.dispatch("message_start", { message: { role: "user", content: "synthetic old request" } });
    oldRun = h.run(async (listener) => { turn(listener, "p0-old-tool"); entered.resolve(); await release.promise; finishTool(listener, "p0-old-tool", "synthetic late old output"); return completion; });
    await entered.promise; assert.match(h.workingText(), /Working · 0s/);
    const oldGroup = h.controller.frames[0].group; t.mock.timers.tick(5000);
    h.user("p0-new-user"); await h.selectPi();
    await h.dispatch("message_start", { message: { role: "user", content: "synthetic new request" } });
    assert.equal(h.workingText(), "Waiting · 0s");
    release.resolve(); await oldRun; assert.equal(h.workingText(), "Waiting · 0s");
    oldGroup.setExpanded(true); assert.match(oldGroup.render(100).map(stripTerminalSequences).join("\n"), /synthetic late old output/);
    const message = p0Message([{ type: "text", text: "synthetic new Pi final" }]);
    await h.dispatch("message_start", { message }); t.mock.timers.tick(10_000);
    message.stopReason = "stop"; await h.dispatch("message_end", { message });
    await h.dispatch("agent_settled", { aborted: false });
    assert.equal(h.workingText(), ""); assert.equal((h.text().match(/Completed · 10s/g) ?? []).length, 1);
    assert.equal(h.controller.frames.length, 1); assert.equal(h.controller.frames[0].group, oldGroup);
  } finally { release.resolve(); if (oldRun) await oldRun; await h.cleanup(); }
});

test("P0 joint: an old null-boundary Native runtime snapshot cannot hijack a new selected ordinary Pi request", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 1_700_000_900_000 });
  const h = await harness(); const entered = deferred(), release = deferred(); let oldRun: Promise<Any> | undefined;
  try {
    await h.loadNative();
    oldRun = h.run(async (listener) => { turn(listener, "p0-unbound-old-tool"); entered.resolve(); await release.promise; finishTool(listener, "p0-unbound-old-tool"); return completion; });
    await entered.promise; await h.loadVisor();
    assert.equal(h.connections.at(-1)!.snapshot!.requests[0].boundaryEntryId, null);
    h.user(); await h.selectPi();
    await h.dispatch("agent_start"); assert.equal(h.workingText(), "Waiting · 0s");
    release.resolve(); await oldRun; t.mock.timers.tick(10_000);
    assert.equal(h.workingText(), "Waiting · 10s"); assert.doesNotMatch(h.text(), /Completed · 10s/);
  } finally { release.resolve(); if (oldRun) await oldRun; await h.cleanup(); }
});

test("A joint: public appendEntry persists one final footer after Commentary/tool cycles; live next round and Visor reload retain it", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 1_700_001_000_000 });
  const h = await harness();
  try {
    await h.loadNative(); await h.loadVisor(); h.user(); await h.dispatch("agent_start");
    for (let i = 0; i < 2; i++) {
      const note = p0Message([{ type: "text", text: `synthetic Commentary ${i}` }]);
      await h.dispatch("message_start", { message: note }); note.stopReason = "stop";
      await h.dispatch("message_end", { message: note });
      await h.dispatch("agent_before_settle", { outcome: "completed", continue: true });
      t.mock.timers.tick(3000);
      const call = p0Message([{ type: "text", text: `synthetic mixed Commentary ${i}` }, { type: "toolCall", id: `a-tool-${i}`, name: "fixture_hold", arguments: {} }]);
      await h.dispatch("message_start", { message: call }); call.stopReason = "toolUse";
      await h.dispatch("message_end", { message: call });
      await h.dispatch("tool_execution_start", { toolCallId: `a-tool-${i}`, toolName: "fixture_hold" });
      t.mock.timers.tick(7000);
      await h.dispatch("tool_execution_end", { toolCallId: `a-tool-${i}`, result: { content: [{ type: "text", text: "synthetic result" }] } });
      assert.equal(h.branch.filter((e) => e.customType === "pi-visor:turn-footer").length, 0);
    }
    const message = p0Message([{ type: "text", text: "synthetic true final" }]);
    await h.dispatch("message_start", { message }); t.mock.timers.tick(5000); message.stopReason = "stop";
    await h.dispatch("message_end", { message }); await h.dispatch("agent_settled", { aborted: false });
    await h.dispatch("agent_settled", { aborted: false });
    const footers = h.branch.filter((e) => e.customType === "pi-visor:turn-footer");
    assert.equal(footers.length, 1); assert.equal(footers[0].data.durationMs, 25000);
    assert.equal(footers[0].data.target.entryId, h.branch.find((e) => e.message === message)!.id);
    assert.equal(h.renderers.has("pi-visor:turn-footer"), false, "no independent visible entry card");
    assert.equal((h.text().match(/Completed · 25s/g) ?? []).length, 1);
    h.user(); await h.dispatch("agent_start"); assert.match(h.text(), /Completed · 25s/);
    const second = p0Message([{ type: "text", text: "synthetic second true final" }]);
    await h.dispatch("message_start", { message: second }); t.mock.timers.tick(1000); second.stopReason = "stop";
    await h.dispatch("message_end", { message: second }); await h.dispatch("agent_settled", { aborted: false });
    assert.equal(h.branch.filter((e) => e.customType === "pi-visor:turn-footer").length, 2);
    await h.unload("visor"); await h.loadVisor();
    h.mode.renderSessionItems(h.branch.map((e) => e.type === "message" ? e.message : e));
    h.mode.renderSessionItems(h.branch.map((e) => e.type === "message" ? e.message : e));
    assert.equal((h.text().match(/Completed · 25s/g) ?? []).length, 1);
    assert.equal((h.text().match(/Completed · 1s/g) ?? []).length, 1);
    assert.equal(h.branch.filter((e) => e.customType === "pi-visor:turn-footer").length, 2);
  } finally { await h.cleanup(); }
});

test("A joint: provider error without body persists its actual terminal message ID, not a component ID or old answer", async () => {
  const h = await harness();
  try {
    await h.loadNative(); await h.loadVisor(); h.user(); await h.dispatch("agent_start");
    await h.run(async () => { throw new Error("synthetic no-body failure"); }, { forward: true, allowError: true });
    await h.dispatch("agent_settled", { aborted: false });
    const footer = h.branch.find((e) => e.customType === "pi-visor:turn-footer")!;
    assert.ok(footer); assert.equal(footer.data.target.kind, "terminal");
    const target = h.branch.find((e) => e.id === footer.data.target.entryId)!;
    assert.equal(target.type, "message"); assert.equal(target.message.role, "assistant"); assert.equal(target.message.stopReason, "error");
    assert.equal(footer.data.durationMs, 0);
    await h.unload("visor"); await h.loadVisor(); h.mode.renderSessionItems(h.branch.map((e) => e.type === "message" ? e.message : e));
    assert.equal(h.text().split("\n").at(-1)?.trim(), "Failed · 0ms");
  } finally { await h.cleanup(); }
});

test("A joint: true settled commits before a host shutdown, but does not paint a footer before terminal UI finishes", async () => {
  const h = await harness();
  try {
    const handle = h.mode.handleEvent;
    h.mode.handleEvent = async function (event: Any) {
      await handle.call(this, event);
      if (event.type === "agent_settled") {
        assert.equal(h.branch.filter((e) => e.customType === "pi-visor:turn-footer").length, 1);
        assert.doesNotMatch(h.text(), /Completed ·/);
        await h.unload("visor", "exit");
      }
    };
    await h.loadVisor(); h.user(); await h.dispatch("agent_start");
    const message = p0Message([{ type: "text", text: "synthetic shutdown final" }]);
    await h.dispatch("message_start", { message }); message.stopReason = "stop";
    await h.dispatch("message_end", { message }); await h.dispatch("agent_settled", { aborted: false });
    assert.equal(h.branch.filter((e) => e.customType === "pi-visor:turn-footer").length, 1);
    await h.loadVisor(); h.mode.renderSessionItems(h.branch.map((e) => e.type === "message" ? e.message : e));
    assert.equal((h.text().match(/Completed ·/g) ?? []).length, 1);
  } finally { await h.cleanup(); }
});
