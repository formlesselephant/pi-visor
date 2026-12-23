import assert from "node:assert/strict";
import test from "node:test";
import * as Pi from "@earendil-works/pi-coding-agent";
import { Container, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { RunGrouping } from "../src/run-integration.js";
import { ThinkingManager } from "../src/thinking.js";
import { TurnBar } from "../src/turn-bar.js";

// The terminal and event feed are synthetic; the status factory, loader, embed/fallback logic,
// public extension UI context and editor rendering are Pi 1.5.2 production code.
const { WorkingStatusIndicator } = await import(
  new URL("./modes/interactive/components/status-indicator.js", import.meta.resolve("@earendil-works/pi-coding-agent")).href,
);
Pi.initTheme("dark");

function harness(api = "synthetic", embedded = true) {
  let paints = 0;
  const widgets: string[] = [];
  const mode = Object.assign(Object.create(Pi.InteractiveMode.prototype), {
    ui: { requestRender: () => { paints++; }, getClearOnShrink: () => false, terminal: { rows: 30 } },
    chatContainer: new Container(), statusContainer: new Container(), pendingTools: new Map(), outputPad: 1,
    workingVisible: true, defaultWorkingMessage: "Host default",
    options: { tuiMode: "regular" },
    setExtensionWidget: (id: string) => widgets.push(id),
    isInitialized: true, footer: { invalidate() {} }, programStatus: { handleEvent() {} },
    showError() {}, flushCompactionQueue() {},
    async handleEvent(this: any, event: { type: string }) {
      if (event.type === "agent_end") this.clearStatusIndicator("working");
      else await (Pi.InteractiveMode.prototype as any).handleEvent.call(this, event);
    },
  });
  Object.defineProperties(mode, {
    session: { value: { isStreaming: false, thinkingLevel: "off" } },
    settingsManager: { value: { getShowTerminalProgress: () => false, getTreeFilterMode: () => "default", getBranchSummarySkipPrompt: () => false } },
    sessionManager: { value: {}, writable: true },
  });
  const pass = (text: string) => text;
  mode.editor = mode.defaultEditor = new Pi.CustomEditor(mode.ui, {
    borderColor: pass, selectList: { selectedPrefix: pass, selectedText: pass, description: pass, scrollInfo: pass, noMatch: pass },
  }, {} as never, { embedWorkingStatus: embedded });
  let ui: any;
  const setup = () => {
    const handlers = new Map<string, Array<(event: object, ctx: object) => void>>();
    const pi = { on(name: string, fn: never) { handlers.set(name, [...(handlers.get(name) ?? []), fn]); } } as never;
    const bar = new TurnBar(new ThinkingManager());
    bar.install(pi);
    const grouping = new RunGrouping();
    grouping.install(pi, bar);
    ui ??= mode.createExtensionUIContext();
    const ctx = { ui, mode: "tui", model: { api }, sessionManager: { getBranch: () => [] } };
    const emit = (type: string, event: object = {}) => { for (const fn of handlers.get(type) ?? []) fn(event, ctx); };
    const respond = () => { emit("message_start", firstDelta); emit("message_update", firstDelta); };
    return { bar, emit, respond, close: (reason = "quit") => emit("session_shutdown", { reason }) };
  };
  const banner = (width = 80) => stripTerminalSequences(mode.editor.render(width)[0]);
  return { mode, setup, banner, widgets, get paints() { return paints; }, get ui() { return ui; } };
}

const firstDelta = { message: { role: "assistant" }, assistantMessageEvent: { type: "text_delta", delta: "synthetic body" } };

const nativeBorder = (editor: any, width: number, hidden: number): string => (Pi.CustomEditor.prototype as any).renderTopBorder.call(editor, width, hidden);
const column = (line: string, value: string) => {
  const at = line.lastIndexOf(value);
  return at < 0 ? -1 : visibleWidth(line.slice(0, at));
};
function compare(editor: any, label: RegExp, width = 180, hidden = 0) {
  const before = nativeBorder(editor, width, hidden), after = editor.renderTopBorder(width, hidden) as string;
  const plain = stripTerminalSequences(before), moved = stripTerminalSequences(after);
  const suffix = / ─+(?: ↑ \d+ more ─*)?$/.exec(plain)!;
  assert.ok(plain.startsWith("── ") && suffix);
  const status = plain.slice(3, suffix.index);
  assert.match(status, label);
  assert.equal(column(moved, status), column(plain, status) - 1, "status must move exactly one display column");
  assert.equal(visibleWidth(before), width);
  assert.equal(visibleWidth(after), width);
  assert.equal(column(moved, `↑ ${hidden} more`), column(plain, `↑ ${hidden} more`));
  if (hidden) assert.match(moved, new RegExp(`↑ ${hidden} more`));
  const color = editor.borderColor;
  assert.equal(after, color("─ ") + before.slice(color("── ").length, -color(suffix[0]).length) + color(" ─" + suffix[0].slice(1)));
  return status;
}

for (const [event, label] of [
  [{ type: "compaction_start", reason: "manual" }, /Compacting context/],
  [{ type: "compaction_start", reason: "threshold" }, /Auto-compacting/],
  [{ type: "compaction_start", reason: "overflow" }, /Context overflow detected, Auto-compacting/],
  [{ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 60_000 }, /Retrying/],
  [{ type: "summarization_retry_scheduled", attempt: 1, maxAttempts: 3, delayMs: 60_000 }, /Retrying/],
  [{ type: "summarization_retry_attempt_start", source: "branchSummary" }, /Summarizing branch/],
  [{ type: "summarization_retry_attempt_start", source: "compaction", reason: "threshold" }, /Auto-compacting/],
] as const) test(`native upper border: ${event.type} ${"reason" in event ? event.reason : "source" in event ? event.source : ""}`, async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"], now: 5000 });
  const h = harness(), turn = h.setup();
  try {
    await h.mode.handleEvent(event);
    for (const hidden of [0, 12]) compare(h.mode.editor, label, 180, hidden);
  } finally { turn.close(); h.mode.clearStatusIndicator(); }
});

for (const [kind, label] of [["confirm", "Waiting for permission"], ["select", "Waiting for answer"]] as const) {
  test(`native upper border: ${label} with and without elapsed time`, (t) => {
    t.mock.timers.enable({ apis: ["Date", "setInterval"], now: 5000 });
    const h = harness(), turn = h.setup();
    try {
      turn.emit("agent_start"); turn.emit("ui_prompt_start", { kind });
      for (const hidden of [0, 12]) compare(h.mode.editor, new RegExp(`${label} · 0s$`), 180, hidden);
      turn.emit("ui_prompt_end"); turn.respond(); turn.emit("ui_prompt_start", { kind }); t.mock.timers.tick(1500);
      for (const hidden of [0, 12]) compare(h.mode.editor, new RegExp(`${label} · 1s$`), 180, hidden);
    } finally { turn.close(); h.mode.clearStatusIndicator(); }
  });
}

test("native Pi border aligns Waiting and Working, preserving width and scroll marker", () => {
  const h = harness(), turn = h.setup();
  const editor = h.mode.editor;
  editor.borderColor = (text: string) => `\x1b[38;5;205m${text}\x1b[39m`;
  const native = (width: number, hidden = 0): string => (Pi.CustomEditor.prototype as any).renderTopBorder.call(editor, width, hidden);
  const compare = (label: string) => {
    for (const hidden of [0, 12]) {
      const before = native(80, hidden), after = editor.renderTopBorder(80, hidden);
      const plain = stripTerminalSequences(before), moved = stripTerminalSequences(after);
      assert.ok(plain.startsWith("── ") && moved.startsWith("─ "));
      assert.equal(moved.indexOf(label), plain.indexOf(label) - 1);
      assert.equal(moved.indexOf("↑"), plain.indexOf("↑"));
      if (hidden) assert.match(moved, /↑ 12 more/);
      assert.equal(moved.length, 80);
      const suffix = / ─+(?: ↑ \d+ more ─*)?$/.exec(plain)![0];
      const color = editor.borderColor;
      assert.equal(after, color("─ ") + before.slice(color("── ").length, -color(suffix).length) + color(" ─" + suffix.slice(1)));
      if (!hidden) assert.equal(h.banner(), moved);
    }
    for (const width of [1, 2, 5, 8, 12]) {
      const narrow = editor.renderTopBorder(width, 12);
      assert.equal(narrow, native(width, 12));
      assert.ok(stripTerminalSequences(narrow).length <= width);
    }
  };
  try {
    turn.emit("agent_start"); compare("Waiting");
    turn.respond(); compare("Working · 0s");
    turn.emit("agent_settled");
    h.mode.showWorkingStatusIndicator();
    for (const hidden of [0, 12]) {
      assert.match(native(180, hidden), /Host default/);
      assert.match(stripTerminalSequences(editor.renderTopBorder(180, hidden)), /^─ .*Host default/);
    }
  } finally { h.mode.clearStatusIndicator(); turn.close(); }
  assert.equal(Object.hasOwn(editor, "renderTopBorder"), false);
});

for (const frames of [[], [""]]) for (const [width, hidden] of [[100, 0], [100, 12], [18, 0]]) {
  test(`native upper border aligns label without spinner: ${JSON.stringify(frames)}, width ${width}, hidden ${hidden}`, () => {
    const h = harness(), turn = h.setup(), editor = h.mode.editor;
    try {
      editor.borderColor = (text: string) => `\x1b[38;5;205m${text}\x1b[39m`;
      h.mode.showWorkingStatusIndicator();
      h.ui.setWorkingMessage("繁體 café extended status 🎉");
      h.ui.setWorkingIndicator({ frames });
      const status = compare(editor, /^繁體 café/, width, hidden);
      if (width === 18) assert.doesNotMatch(status, /extended status/);
      for (const w of [1, 2, 5]) assert.equal(editor.renderTopBorder(w, 12), nativeBorder(editor, w, 12));
      h.ui.setWorkingMessage("");
      assert.equal(editor.renderTopBorder(width, hidden), nativeBorder(editor, width, hidden));
    } finally { turn.close(); h.mode.clearStatusIndicator(); }
  });
}

test("native upper border: wide ANSI spinner, clipped extension label and spinner-only overflow", () => {
  const h = harness(), editor = h.mode.editor;
  const original = editor.renderTopBorder;
  let draws = 0;
  const counted = function (this: unknown, width: number, hidden: number) { draws++; return original.call(this, width, hidden); };
  editor.renderTopBorder = counted;
  const turn = h.setup();
  try {
    editor.borderColor = (text: string) => `\x1b[38;5;205m${text}\x1b[39m`;
    h.mode.showWorkingStatusIndicator();
    h.ui.setWorkingMessage("繁體 café extended status 🎉");
    h.ui.setWorkingIndicator({ frames: ["\x1b[36m界 ◇\x1b[39m"] });
    compare(editor, /界 ◇ 繁體 café extended status 🎉/, 180, 12);
    const clipped = compare(editor, /界 ◇ 繁體/, 20);
    assert.doesNotMatch(clipped, /extended status/);
    editor.borderColor = (text: string) => `\x1b[38;5;33m${text}\x1b[39m`;
    h.mode.activeStatusIndicator.invalidate();
    compare(editor, /界 ◇ 繁體/, 180, 12);
    const narrow = nativeBorder(editor, 34, 12);
    assert.match(stripTerminalSequences(narrow), /^── 界 ◇ ─+ ↑ 12 more /);
    const indicator = h.mode.activeStatusIndicator;
    const render = indicator.renderInBorder.bind(indicator), spinner = indicator.renderSpinnerInBorder.bind(indicator);
    let labelDraws = 0, spinnerDraws = 0;
    indicator.renderInBorder = (width: number) => { labelDraws++; return render(width); };
    indicator.renderSpinnerInBorder = (width: number) => { spinnerDraws++; return spinner(width); };
    const before = draws;
    assert.equal(editor.renderTopBorder(34, 12), narrow);
    assert.deepEqual([draws - before, labelDraws, spinnerDraws], [1, 1, 1]);
    for (const [width, hidden] of [[1, 0], [2, 12], [5, 0], [9, 0], [12, 12]]) {
      assert.equal(editor.renderTopBorder(width, hidden), nativeBorder(editor, width, hidden));
    }
  } finally { turn.close(); h.mode.clearStatusIndicator(); }
  assert.equal(editor.renderTopBorder, counted, "instance rollback restores the original own descriptor");
});

test("native upper border: missing, unknown, stale and custom hosts return native bytes", () => {
  const h = harness(), turn = h.setup(), editor = h.mode.editor;
  const unchanged = (target = editor) => assert.equal(target.renderTopBorder(180, 12), nativeBorder(target, 180, 12));
  try {
    unchanged();
    h.mode.showWorkingStatusIndicator();
    const original = h.mode.activeStatusIndicator;
    original.kind = "unknown"; unchanged(); original.kind = "working";
    const other = new WorkingStatusIndicator(h.mode.ui, "Stale loader", { frames: ["⠋"] });
    editor.setWorkingStatusIndicator(other); unchanged(); editor.setWorkingStatusIndicator(original);
    h.mode.activeWorkingIndicatorEmbedded = false; unchanged(); h.mode.activeWorkingIndicatorEmbedded = true;
    const pass = (text: string) => text;
    class UserEditor extends Pi.CustomEditor {}
    const custom = new UserEditor(h.mode.ui, { borderColor: pass, selectList: { selectedPrefix: pass, selectedText: pass, description: pass, scrollInfo: pass, noMatch: pass } }, {} as never, { embedWorkingStatus: true });
    h.mode.editor = custom; custom.setWorkingStatusIndicator(original); unchanged(custom); unchanged(); h.mode.editor = editor;
    original.renderInBorder = () => "unrecognized shape"; unchanged();
  } finally { turn.close(); h.mode.clearStatusIndicator(); }
});

test("native Pi editor: one animated Waiting in the upper border before turn_start; silent time advances to real settle", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"], now: 5000 });
  const h = harness(); const turn = h.setup();
  try {
    turn.emit("agent_start"); // deliberately no turn_start, no streamed output
    const initial = h.banner();
    assert.match(initial, /^─ .*Waiting.*─+$/);
    assert.equal(h.mode.activeStatusIndicator.kind, "working");
    assert.equal(h.mode.statusContainer.children.length, 0);
    assert.deepEqual(h.widgets, []);
    t.mock.timers.tick(500);
    assert.notEqual(h.banner(), initial, "Pi's own loader animates the embedded status");
    const loader = h.mode.activeStatusIndicator;
    turn.respond();
    t.mock.timers.tick(2_000);
    assert.match(h.banner(), /Working · 2s/);
    assert.equal(h.mode.activeStatusIndicator, loader, "elapsed text updates reuse the same loader");
    await h.mode.handleEvent({ type: "agent_end" });
    assert.match(h.banner(), /Working · 2s/, "a provider end is not settled");
    turn.emit("agent_settled");
    assert.equal(h.banner(), "─".repeat(80));
    assert.equal(h.mode.workingMessage, undefined);
    const before = h.paints;
    t.mock.timers.tick(10_000);
    assert.equal(h.paints, before, "both the Visor elapsed refresh and Pi's loader stop");
  } finally { turn.close(); }
});

test("native Pi editor: compaction and retry retain their own indicator, countdown and Esc; only live Working returns", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"], now: 5000 });
  const h = harness(); const turn = h.setup();
  try {
    const escaped: string[] = [];
    const normal = () => escaped.push("normal");
    h.mode.defaultEditor.onEscape = normal;
    h.mode.session.abortCompaction = () => escaped.push("compaction");
    h.mode.session.abortRetry = () => escaped.push("retry");
    turn.emit("agent_start"); turn.respond();
    await h.mode.handleEvent({ type: "compaction_start", reason: "manual" });
    h.mode.defaultEditor.onEscape(); t.mock.timers.tick(1000);
    assert.match(h.banner(), /Compacting context/);
    assert.doesNotMatch(h.banner(), /Working/);
    assert.equal(h.mode.statusContainer.children.length, 0);
    await h.mode.handleEvent({ type: "compaction_end", reason: "manual", aborted: true });
    assert.equal(h.mode.defaultEditor.onEscape, normal);
    assert.match(h.banner(), /Working · 1s/);
    await h.mode.handleEvent({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 5000 });
    h.mode.defaultEditor.onEscape(); t.mock.timers.tick(1000);
    assert.match(h.banner(), /Retrying \(1\/3\) in 4s/);
    assert.doesNotMatch(h.banner(), /Working/);
    assert.equal(h.mode.statusContainer.children.length, 0);
    turn.emit("agent_settled");
    assert.equal(h.mode.activeStatusIndicator.kind, "retry");
    await h.mode.handleEvent({ type: "auto_retry_end", success: true }); t.mock.timers.tick(1000);
    assert.equal(h.mode.defaultEditor.onEscape, normal);
    assert.equal(h.mode.activeStatusIndicator, undefined);
    assert.deepEqual(escaped, ["compaction", "retry"]);
  } finally { turn.close(); h.mode.clearStatusIndicator(); }
});

test("native /tree: retry-finished clears only retry; tree finally clears summary before an active Working can return", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"], now: 5000 });
  const h = harness(), turn = h.setup();
  try {
    turn.emit("agent_start"); turn.respond();
    for (const settle of [false, true]) {
      let finish!: (result: { cancelled: boolean }) => void;
      const pending = new Promise<{ cancelled: boolean }>((resolve) => { finish = resolve; });
      h.mode.session.navigateTree = () => pending;
      h.mode.sessionManager = { getLeafId: () => "leaf", getEntry: () => undefined, getTree: () => [{ entry: { type: "message", id: "ancestor", parentId: null, message: { role: "user", content: "fixture" } }, children: [] }] };
      h.mode.showExtensionSelector = async () => "Summarize";
      h.mode.showStatus = () => {};
      let select!: (id: string) => Promise<void>;
      h.mode.showSelector = (factory: any) => { select = factory(() => {}).component.treeList.onSelect; };
      h.mode.showTreeSelector();
      const navigating = select("ancestor"); await Promise.resolve();
      try {
        const summary = h.mode.activeStatusIndicator;
        assert.equal(summary.kind, "branchSummary");
        compare(h.mode.editor, /Summarizing branch/);
        await h.mode.handleEvent({ type: "summarization_retry_scheduled", attempt: 1, maxAttempts: 3, delayMs: 5000 });
        await h.mode.handleEvent({ type: "summarization_retry_attempt_start", source: "branchSummary" });
        const restarted = h.mode.activeStatusIndicator;
        assert.equal(restarted.kind, "branchSummary");
        await h.mode.handleEvent({ type: "summarization_retry_finished" }); t.mock.timers.tick(1000);
        assert.equal(h.mode.activeStatusIndicator, restarted);
        assert.doesNotMatch(h.banner(), /Working/);
        assert.equal(h.mode.statusContainer.children.length, 0);
        if (settle) turn.emit("agent_settled");
      } finally { finish({ cancelled: true }); await navigating; }
      assert.equal(h.mode.activeStatusIndicator, undefined, "actual tree finally clears branch summary");
      t.mock.timers.tick(500);
      if (settle) assert.equal(h.mode.activeStatusIndicator, undefined);
      else assert.match(h.banner(), /Working/);
    }
  } finally { turn.close(); h.mode.clearStatusIndicator(); }
});

test("native Pi editor: AGY claim handoff preserves Native's label; reload never resurrects Visor state", (t) => {
  t.mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"], now: 5000 });
  const h = harness("agy-native"); const turn = h.setup();
  try {
    turn.emit("agent_start");
    assert.doesNotMatch(h.banner(), /Waiting|Working/, "a never-acquired claim writes nothing");
    turn.emit("agent_settled");
    turn.bar.setAgyClaim(true); h.mode.session.isStreaming = true;
    turn.emit("agent_start"); assert.match(h.banner(), /Waiting/);
    turn.bar.onAgyRequest({ requestId: "synthetic", boundaryEntryId: null, phase: "thinking", revision: 1, outcome: "running", tools: [] } as never);
    turn.respond();
    assert.match(h.banner(), /Working/);
    const loader = h.mode.activeStatusIndicator;
    turn.bar.setAgyClaim(false);
    h.ui.setWorkingMessage("Native resumed"); // synchronous producer claim-release callback (also exercised by joint test)
    assert.equal(h.mode.activeStatusIndicator, loader, "handoff reuses the one native loader");
    compare(h.mode.editor, /Native resumed/, 180, 12);
    t.mock.timers.tick(7000);
    assert.match(h.banner(), /Native resumed/);
    h.mode.session.isStreaming = false;
    h.mode.clearStatusIndicator(); h.ui.setWorkingMessage(undefined);
    turn.bar.setAgyClaim(true); turn.emit("agent_start");
    assert.match(h.banner(), /Waiting/);
    turn.close("reload");
    assert.equal(Object.hasOwn(h.mode.defaultEditor, "renderTopBorder"), false);
    assert.doesNotMatch(h.banner(), /Working|Waiting/);
    const replacement = h.setup(); // retained UI factory capture, as in reload
    try {
      const before = h.paints;
      t.mock.timers.tick(10_000);
      assert.equal(h.mode.workingMessage, undefined);
      assert.equal(h.paints, before);
      assert.deepEqual(h.widgets, []);
      replacement.bar.setAgyClaim(true);
      replacement.emit("agent_start");
      compare(h.mode.editor, /Waiting/, 180, 12);
      replacement.emit("agent_settled");
    } finally { replacement.close(); }
  } finally { turn.close(); h.mode.clearStatusIndicator(); }
});

test("native Pi fallback: non-embedding editor gets the existing single Pi status container", () => {
  const h = harness("synthetic", false); const turn = h.setup();
  try {
    turn.emit("agent_start");
    assert.doesNotMatch(h.banner(), /Waiting/);
    assert.equal(h.mode.editor.renderTopBorder(180, 12), nativeBorder(h.mode.editor, 180, 12));
    assert.equal(h.mode.statusContainer.children.length, 1);
    assert.match(h.mode.statusContainer.render(80).map(stripTerminalSequences).join("\n"), /Waiting/);
    assert.deepEqual(h.widgets, []);
    turn.emit("agent_settled");
    assert.equal(h.mode.statusContainer.children.length, 0);
  } finally { turn.close(); }
});
