import assert from "node:assert/strict";
import { before, test } from "node:test";
import * as Pi from "@earendil-works/pi-coding-agent";
import { Container, getCapabilities, ScrollView, setCapabilities, Text, TuiAltScreen, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { ThinkingManager, type ThoughtLine } from "../src/thinking.js";
import { RunGroup } from "../src/run-group.js";
import { TranscriptGrouping } from "../src/run-integration.js";
import { formatTime } from "../src/format.js";
import { patchToolExecutionComponent } from "../src/tool-display.js";
import visorExtension from "../index.js";
// @ts-expect-error Plain-JS profiling fixtures deliberately have no declaration package.
import { mockTerminal } from "./fixtures/profiling-fixture.js";
// @ts-expect-error Read-only geometry helper observes real render caches, never rerenders.
import { cachedChildren, firstMouseRegion, visiblePoint } from "./fixtures/native-geometry.js";

const tm = await import(new URL("./modes/interactive/theme/theme.js", import.meta.resolve("@earendil-works/pi-coding-agent")).href);
Pi.initTheme("dark");
const manager = new ThinkingManager();
before(() => { assert.ok(manager.installPatch()); assert.ok(patchToolExecutionComponent()); });
const ui = { requestRender() {} } as never;
const message = (text: string, thought = true) => ({ role: "assistant", content: [
  ...(thought ? [{ type: "thinking", thinking: "synthetic reasoning first\nsynthetic reasoning last" }] : []),
  { type: "text", text }], timestamp: 1700000000000, stopReason: "toolUse", api: "fixture", provider: "fixture", model: "fixture",
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } } as never);
function assistant() {
  const owner: any = new Pi.AssistantMessageComponent(message("ordinary final prose outside thinking"));
  return { owner, line: () => owner.contentContainer.children.find((c: any) => c.__visorThoughtLine) as ThoughtLine };
}
function tool() {
  const c = new Pi.ToolExecutionComponent("bash", "mouse-fixture", { command: "synthetic not executed" }, {}, undefined, ui, process.cwd());
  c.setArgsComplete(); c.updateResult({ content: [{ type: "text", text: "synthetic result one\nsynthetic result two" }], isError: false });
  return c;
}
function screenFixture(component: Container) {
  const scroll = new ScrollView(component, { primary: true, scrollbar: "hidden" });
  const native = new TuiAltScreen(mockTerminal(120, () => {}));
  const screen = native as any; // reflect actual same-version host private seams; no stub dispatch
  screen.requestRender = () => {};
  native.setLayoutRoot(scroll); screen.altScreenActive = true; screen.stopped = false;
  const paint = () => { screen.contentChanged = true; screen.doRender(); };
  const bounds = (target: object): any => {
    const seen = new Set();
    const visit = (box: any): any => {
      if (!box || seen.has(box.component)) return;
      seen.add(box.component);
      if (box.component === target) return box;
      for (const child of cachedChildren(box)) { const found = visit(child); if (found) return found; }
    };
    return visit(screen.currentLayout?.root);
  };
  const gesture = (point: { x: number; y: number }, button = 0) => {
    screen.lastClick = undefined; screen.lastComponentClick = undefined; // separate deliberate gestures, not double/triple selection
    screen.handleViewportInput(`\x1b[<${button};${point.x + 1};${point.y + 1}M`);
    screen.handleViewportInput(`\x1b[<${button};${point.x + 1};${point.y + 1}m`);
    paint();
  };
  paint();
  return { screen, scroll, paint, bounds, gesture, close: () => native.stop({ preserveScreen: true }) };
}
function point(box: any, row = 0): { x: number; y: number } {
  assert.ok(box, "actual rendered target must exist");
  const result = visiblePoint(box, row, 2);
  assert.ok(result, "actual target must be visible and clipped");
  return result;
}

test("standalone native thought press/release uses only the owner flag; reasoning rows and prose stay distinct", () => {
  const a = assistant(), doc = new Container(); doc.addChild(a.owner);
  const f = screenFixture(doc);
  let invalidates = 0; const invalidate = a.owner.invalidate.bind(a.owner);
  a.owner.invalidate = () => { invalidates++; invalidate(); };
  try {
    f.gesture(point(f.bounds(a.line())));
    assert.equal(a.owner.expanded, true); assert.equal(invalidates, 1);
    const expanded = f.bounds(a.line()); assert.ok(expanded.rect.height > 1);
    f.gesture(point(expanded, expanded.rect.height - 1));
    assert.equal(a.owner.expanded, false); assert.equal(invalidates, 2);
    const own = f.bounds(a.owner), thought = f.bounds(a.line());
    f.gesture(point(own, thought.rect.y - own.rect.y + thought.rect.height + 1));
    assert.equal(a.owner.expanded, false); assert.equal(invalidates, 2, "ordinary/final prose must not toggle thought");
    a.owner.setExpanded(true); f.paint(); assert.equal(a.line().expanded, true, "Ctrl+O owner path shares the same state");
  } finally { f.close(); }
});

test("native mouse: a Thought after prose owns the title and details, not either surrounding spacer", () => {
  const raw = { ...(message("") as object), content: [
    { type: "text", text: "Synthetic before" }, { type: "thinking", thinking: "First detail.\n\nSecond detail." },
    { type: "text", text: "Synthetic after" },
  ] };
  const owner: any = new Pi.AssistantMessageComponent(raw as never);
  const line = () => owner.contentContainer.children.find((child: any) => child.__visorThoughtLine) as ThoughtLine;
  const doc = new Container(); doc.addChild(owner);
  const f = screenFixture(doc);
  try {
    let bounds = f.bounds(line());
    assert.equal(bounds.rect.y - f.bounds(owner).rect.y, 3, "one native top row, one prose row, one separator");
    f.gesture(point(f.bounds(owner), 2)); assert.equal(owner.expanded, false);
    f.gesture(point(bounds)); assert.equal(owner.expanded, true);
    bounds = f.bounds(line());
    assert.equal(bounds.rect.height, 4, "title, two detail paragraphs and their own blank line only");
    const afterThought = bounds.rect.y - f.bounds(owner).rect.y + bounds.rect.height;
    f.gesture(point(f.bounds(owner), afterThought)); assert.equal(owner.expanded, true, "the following spacer does not toggle Thought");
    f.gesture(point(f.bounds(owner), afterThought + 1)); assert.equal(owner.expanded, true, "the following prose does not toggle Thought");
    f.gesture(point(bounds, bounds.rect.height - 1)); assert.equal(owner.expanded, false);
  } finally { f.close(); }
});

test("normalized native thought handler ignores bounds, press/release, non-primary, wheel and motion", () => {
  const owner: any = { __visorThinking: "synthetic reasoning", invalidate() { this.calls = (this.calls ?? 0) + 1; } };
  const line = manager.makeThoughtLine(owner, { durMs: 0, tokens: 1 }, 1);
  const event: TuiMouseEvent = { type: "click", button: "left", x: 2, y: 0, width: 120, height: 1,
    screenX: 2, screenY: 0, shift: false, alt: false, ctrl: false };
  for (const change of [{ x: -1 }, { x: 120 }, { y: -1 }, { y: 1 }, { x: NaN },
    { type: "press" }, { type: "release" }, { type: "move" }, { type: "drag" }, { type: "wheel" }, { button: "right" }, { button: "middle" }] as const) {
    assert.equal(line.handleMouse({ ...event, ...change }), undefined);
    assert.equal(line.expanded, false); assert.equal(owner.calls, undefined);
  }
  assert.deepEqual(line.handleMouse(event), { handled: true, render: true });
  assert.equal(line.expanded, true); assert.equal(owner.__visorThinkExpanded, true); assert.equal(owner.calls, 1);
});

test("actual native grouped thought/commentary press-release keeps independent states", () => {
  const group = new RunGroup({ index: 1, live: true }, () => tm.theme);
  const a = assistant(); const note = group.addCommentary(a.owner); group.addTool(tool());
  const doc = new Container(); doc.addChild(group);
  const f = screenFixture(doc);
  try {
    let row = group.childRows.find((r) => r.child === note)!;
    const base = f.bounds(group);
    f.gesture(point(base, row.start)); assert.equal(note.expanded, true);
    row = group.childRows.find((r) => r.child === note)!;
    const thought = note.thoughtLayout(row.width)[0];
    f.gesture(visiblePoint(f.bounds(group), row.start + thought.start, 2 + thought.x)!);
    assert.equal(a.owner.expanded, true); assert.equal(note.expanded, true);
    row = group.childRows.find((r) => r.child === note)!;
    f.gesture(point(f.bounds(group), row.start + row.height - 1));
    assert.equal(note.expanded, false); assert.equal(a.owner.expanded, true);
    group.setExpanded(false); f.paint(); assert.equal(a.owner.expanded, true, "note thought remains independent of text-note cascade");
    group.setExpanded(true); f.paint(); assert.equal(note.expanded, true);
  } finally { f.close(); }
});

test("actual native selection drag, non-primary input and links do not toggle managed thought", () => {
  const a = assistant(), doc = new Container(); doc.addChild(a.owner);
  const link = new Text("\x1b]8;;https://example.invalid\x07synthetic link\x1b]8;;\x07", 0, 0); doc.addChild(link);
  const f = screenFixture(doc); let opened = 0; f.screen.openUrl = () => { opened++; };
  try {
    const p = point(f.bounds(a.line()));
    f.gesture(p, 2); assert.equal(a.owner.expanded, false);
    f.screen.handleViewportInput(`\x1b[<64;${p.x + 1};${p.y + 1}M`); f.paint(); assert.equal(a.owner.expanded, false);
    f.screen.lastClick = undefined;
    f.screen.handleViewportInput(`\x1b[<0;${p.x + 1};${p.y + 1}M`);
    f.screen.handleViewportInput(`\x1b[<32;${p.x + 4};${p.y + 1}M`);
    f.screen.handleViewportInput(`\x1b[<0;${p.x + 4};${p.y + 1}m`); f.paint();
    assert.equal(a.owner.expanded, false, "a selection drag is not a click");
    f.gesture(point(f.bounds(link))); assert.equal(opened, 1); assert.equal(a.owner.expanded, false);
  } finally { f.close(); }
});

test("user clock preserves Pi's native background, OSC 133/8, and link and selection coordinates", () => {
  const saved = getCapabilities();
  setCapabilities({ ...saved, hyperlinks: true });
  const doc = new Container();
  const grouping = new TranscriptGrouping(doc, () => tm.theme, () => {});
  try {
    assert.ok(grouping.install());
    const at = new Date(2024, 8, 12, 9, 30, 2).getTime();
    const url = "https://example.invalid/turn-clock";
    const content = `[synthetic turn-clock link](${url})`;
    const owner = new Pi.UserMessageComponent(content);
    grouping.beforeMessage({ role: "user", content, timestamp: at });
    const baseline = owner.render(120);
    const linkRow = baseline.findIndex((line) => line.includes(`\x1b]8;;${url}`));
    assert.ok(linkRow > 0, "native Markdown provides the OSC 8, not the clock decorator");
    const narrow = owner.render(9);
    doc.addChild(owner);
    const timestamped = owner.render(120);
    assert.equal(timestamped.length, baseline.length);
    assert.ok(timestamped[0].includes(formatTime(at)), JSON.stringify(timestamped[0]));
    assert.equal(timestamped[0].replace(tm.theme.fg("dim", formatTime(at)!), " ".repeat(8)), baseline[0], "only the eight rightmost cells change, within native background and OSC 133");
    assert.deepEqual(timestamped.slice(1), baseline.slice(1));
    assert.deepEqual(owner.render(9), narrow);
    const styled = owner.render(120);
    owner.addChild(new Text("not a native user layout", 0, 0));
    assert.equal(owner.render(120)[0], baseline[0], "unverified layout is left alone");
    owner.removeChild(owner.children.at(-1)!);
    assert.deepEqual(owner.render(120), styled);
    const f = screenFixture(doc);
    try {
      const opened: string[] = []; f.screen.openUrl = (target: string) => opened.push(target);
      f.gesture(point(f.bounds(owner), linkRow));
      assert.deepEqual(opened, [url]);
      f.gesture({ ...point(f.bounds(owner)), x: 116 });
      assert.deepEqual(opened, [url], "the time has no hyperlink or mouse action of its own");
      const { x, y } = point(f.bounds(owner), linkRow);
      f.screen.handleViewportInput(`\x1b[<0;${x + 1};${y + 1}M`);
      f.screen.handleViewportInput(`\x1b[<32;${x + 8};${y + 1}M`);
      f.screen.handleViewportInput(`\x1b[<0;${x + 8};${y + 1}m`);
      assert.equal(f.screen.hasActiveSelection(), true);
      assert.deepEqual(opened, [url], "dragging the native link text selects rather than opens");
    } finally { f.close(); }
  } finally {
    grouping.dispose();
    setCapabilities(saved);
  }
});

test("native ownership survives factory reload", () => {
  const createRuntime = () => {
    const shutdown: Array<(event: any) => void> = [];
    const pi = new Proxy({ on(event: string, fn: any) { if (event === "session_shutdown") shutdown.push(fn); } },
      { get(target, key) { return key in target ? (target as any)[key] : () => {}; } });
    visorExtension(pi as never);
    return () => { for (const handler of shutdown) handler({ reason: "reload" }); };
  };
  for (let reload = 0; reload < 3; reload++) {
    const stop = createRuntime();
    const a = assistant(), c = tool(), doc = new Container(); doc.addChild(c); doc.addChild(a.owner);
    const f = screenFixture(doc);
    let calls = 0; const set = c.setExpanded.bind(c); c.setExpanded = (value) => { calls++; set(value); };
    try {
      f.gesture(point(firstMouseRegion(f.bounds(c)))); assert.equal(calls, 1); assert.equal((c as any).expanded, true);
      f.gesture(point(f.bounds(a.line()))); assert.equal(a.owner.expanded, true);
    } finally { f.close(); stop(); }
  }
});

test("actual standalone native tool toggles once", () => {
  const c = tool(), doc = new Container(); doc.addChild(c);
  const f = screenFixture(doc);
  let toggles = 0; const set = c.setExpanded.bind(c);
  c.setExpanded = (value) => { toggles++; set(value); };
  try {
    f.gesture(point(firstMouseRegion(f.bounds(c))));
    assert.equal(toggles, 1); assert.equal((c as any).expanded, true);
  } finally { f.close(); }
});
