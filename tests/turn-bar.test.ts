/** Label/coalescing and outcome behavior; native placement and animation are covered by native-working.test.ts. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { ThinkingManager } from "../src/thinking.js";
import { TurnBar } from "../src/turn-bar.js";

const FIXED_NOW = 1_700_000_000_000;

function setup() {
  const writes: Array<string | undefined> = [];
  const widgets: unknown[] = [];
  const handlers = new Map<string, (e: unknown, ctx: unknown) => void>();
  const pi = { on: (event: string, handler: never) => { handlers.set(event, handler as never); } };
  const ctx = {
    sessionManager: { getBranch: () => [] },
    ui: {
      theme: { fg: (_c: string, s: string) => s },
      setWidget: (_id: string, content: unknown) => { widgets.push(content); },
      setWorkingVisible: () => {},
      setWorkingIndicator: () => {},
      setWorkingMessage: (value?: string) => { writes.push(value); },
    },
  };
  const bar = new TurnBar(new ThinkingManager());
  bar.install(pi as never);
  const messages = () => writes.filter((value) => value !== undefined);
  const text = () => writes.at(-1) ?? "";
  return { handlers, ctx, bar, writes, widgets, messages, text };
}

function withFixedTime<T>(fn: () => T): T {
  const realNow = Date.now;
  Date.now = () => FIXED_NOW;
  try {
    return fn();
  } finally {
    Date.now = realNow;
  }
}

const textDelta = (delta: string, message: { role: string; content: unknown[] } = { role: "assistant", content: [] }) => ({
  message: { ...message }, assistantMessageEvent: { type: "text_delta", delta },
});
function startAssistant(s: ReturnType<typeof setup>) {
  const message = { role: "assistant", content: [] };
  s.handlers.get("message_start")!({ message }, s.ctx);
  return { delta: (text: string) => s.handlers.get("message_update")!(textDelta(text, message), s.ctx),
    end: () => s.handlers.get("message_end")!({ message: { ...message, stopReason: "stop" } }, s.ctx) };
}

test("rapid deltas publish at most one native label per throttle window", () => {
  let now = FIXED_NOW;
  const realNow = Date.now;
  Date.now = () => now;
  const s = setup();
  try {
    s.handlers.get("agent_start")!({}, s.ctx);
    // Total clock starts at submission (submittedAt), so Waiting -> Working never jumps back to 0s.
    const assistant = startAssistant(s);
    now += 2000;
    assistant.delta("xxxxxxxx"); assistant.delta("yyyyyyyy");
    assert.match(s.text(), /Working · 2s$/);
    now += 2000;
    assistant.delta("zzzzzzzz"); assistant.delta("aaaaaaaa");
    const rendered = s.text(); assistant.end();
    s.handlers.get("agent_settled")!({ aborted: false }, s.ctx);
    assert.equal(s.messages().length, 3);
    assert.match(rendered, /^Working · 4s$/);
    assert.equal(s.text(), "", "terminal status is removed, not left above the editor");
    assert.equal(s.bar.snapshot?.outcome, "completed");
    assert.equal(s.bar.snapshot!.endedAt! - s.bar.snapshot!.submittedAt, 4000);
  } finally {
    s.handlers.get("session_shutdown")!({}, s.ctx);
    Date.now = realNow;
  }
});

test("Pi agent start publishes Waiting to the native loader without installing a widget or changing loader options", () => {
  const s = setup();
  const effects: string[] = [];
  s.ctx.ui.setWorkingVisible = () => { effects.push("visible"); };
  s.ctx.ui.setWorkingIndicator = () => { effects.push("options"); };
  try {
    s.handlers.get("agent_start")!({}, s.ctx);
    assert.equal(s.text(), "Waiting · 0s");
    assert.deepEqual(s.widgets, []);
    assert.deepEqual(effects, []);
  } finally { s.bar.dispose(); }
});

test("an unchanged line never republishes the native message", () => {
  const { bar, ctx, messages } = withFixedTime(() => {
    const s = setup();
    s.handlers.get("agent_start")!({}, s.ctx);
    (s.bar as unknown as { tick: () => void }).tick();
    (s.bar as unknown as { tick: () => void }).tick();
    s.handlers.get("session_shutdown")!({}, s.ctx);
    return s;
  });
  void bar;
  void ctx;
  // agent_start's own tick publishes once; the two manual ticks are identical.
  assert.equal(messages().length, 1);
});

test("P0 bar: empty/whitespace placeholders and tool argument fragments stay Waiting", (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: FIXED_NOW });
  const s = setup();
  try {
    s.handlers.get("agent_start")!({}, s.ctx);
    const message = { role: "assistant", content: [] };
    s.handlers.get("message_start")!({ message }, s.ctx);
    for (const [type, delta] of [["start", ""], ["text_start", ""], ["thinking_delta", "\n "], ["text_delta", ""], ["toolcall_delta", "{\""]]) {
      s.handlers.get("message_update")!({ message: { ...message }, assistantMessageEvent: { type, delta } }, s.ctx);
    }
    t.mock.timers.tick(9000);
    assert.equal(s.text(), "Waiting · 9s");
    assert.equal(s.bar.snapshot!.respondedAt, undefined);
  } finally { s.handlers.get("session_shutdown")!({}, s.ctx); }
});

test("stage one: only the live bound thinking block starts Working; duplicate starts do not move either clock", (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: FIXED_NOW });
  const s = setup();
  const emit = (name: string, event: object = {}) => s.handlers.get(name)!(event, s.ctx);
  const send = (message: object, contentIndex?: number) => emit("message_update", { message, assistantMessageEvent: { type: "thinking_start", contentIndex } });
  try {
    emit("agent_start"); emit("message_start", { message: { role: "user" } });
    const old = { role: "assistant", timestamp: FIXED_NOW, api: "synthetic", provider: "synthetic", model: "synthetic", content: [{ type: "thinking", thinking: "" }] };
    emit("message_start", { message: old });
    emit("message_start", { message: { role: "user" } });
    const current = { ...old, content: [{ type: "thinking", thinking: "" }, { type: "text", text: "" }] };
    const unrelated = structuredClone(current);
    t.mock.timers.tick(2_000);
    send(unrelated, 0); send({ ...old }, 0);
    emit("message_start", { message: current });
    send({ ...old }, 0); send(unrelated, 0);
    const late = structuredClone(old);
    late.content[0].thinking = "synthetic late old thought";
    emit("message_update", { message: late, assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: late.content[0].thinking } });
    emit("message_end", { message: { ...late, stopReason: "stop" } });
    emit("message_update", textDelta("ambiguous response", unrelated));
    for (const index of [undefined, -1, 0.5, 1, 3]) send({ ...current }, index);
    assert.equal(s.text(), "Waiting · 2s");
    assert.equal(s.bar.snapshot!.respondedAt, undefined);
    t.mock.timers.tick(2_000); send({ ...current }, 0);
    assert.equal(s.text(), "Working · 4s");
    assert.equal(s.bar.snapshot!.respondedAt, FIXED_NOW + 4_000);
    assert.equal(s.bar.snapshot!.contentRespondedAt, undefined);
    t.mock.timers.tick(4_000); send({ ...current }, 0);
    assert.equal(s.bar.snapshot!.respondedAt, FIXED_NOW + 4_000);
    assert.equal(s.bar.snapshot!.contentRespondedAt, undefined);
    t.mock.timers.tick(4_000);
    current.content[0].thinking = "synthetic";
    send({ ...current }, 0); // Both facts can be present in the same public observation.
    assert.equal(s.text(), "Working · 12s");
    assert.equal(s.bar.snapshot!.contentRespondedAt, FIXED_NOW + 12_000);
    t.mock.timers.tick(3_000); emit("agent_settled", { aborted: true });
    assert.equal(s.bar.snapshot!.outcome, "cancelled");
    assert.equal(s.bar.snapshot!.endedAt! - s.bar.snapshot!.submittedAt, 15_000);
  } finally { s.bar.dispose(); }
});

test("stage one: repeating an accepted continuity-only partial does not qualify it for empty thinking start", (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: FIXED_NOW });
  const s = setup();
  const emit = (name: string, event: object = {}) => s.handlers.get(name)!(event, s.ctx);
  const initial = { role: "assistant", timestamp: FIXED_NOW, api: "synthetic", provider: "synthetic", model: "synthetic", content: [] };
  const partial = { ...initial, content: [{ type: "thinking", thinking: "" }] };
  const update = (message: object) => emit("message_update", { message, assistantMessageEvent: { type: "thinking_start", contentIndex: 0 } });
  try {
    emit("agent_start"); emit("message_start", { message: initial });
    t.mock.timers.tick(4_000); update(partial); // Envelope match, not a strong start binding.
    t.mock.timers.tick(2_000); update(partial); update({ ...partial, timestamp: Date.now() });
    assert.equal(s.text(), "Waiting · 6s");
    assert.equal(s.bar.snapshot!.respondedAt, undefined);
    emit("message_end", { message: { ...partial, timestamp: Date.now(), stopReason: "aborted" } });
    emit("agent_settled");
    assert.equal(s.bar.snapshot!.outcome, "cancelled", "matched message_end, without an outer abort override");
    assert.equal(s.bar.snapshot!.respondedAt, undefined);
  } finally { s.bar.dispose(); }
});

test("P0 bar: long silent tools and permission/question waits advance the same first-response clock", (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: FIXED_NOW });
  const s = setup();
  try {
    s.handlers.get("agent_start")!({}, s.ctx); t.mock.timers.tick(4000);
    s.handlers.get("tool_execution_start")!({ toolCallId: "tool-1", toolName: "bash" }, s.ctx);
    assert.match(s.text(), /Working · 4s$/);
    assert.equal(s.bar.snapshot!.respondedAt, s.bar.snapshot!.contentRespondedAt, "direct tool records both facts together");
    t.mock.timers.tick(12_000); assert.match(s.text(), /Working · 16s$/);
    s.handlers.get("ui_prompt_start")!({ kind: "confirm" }, s.ctx);
    t.mock.timers.tick(5_000); assert.match(s.text(), /Waiting for permission · 21s$/);
    s.handlers.get("ui_prompt_end")!({}, s.ctx);
    s.handlers.get("ui_prompt_start")!({ kind: "input" }, s.ctx);
    t.mock.timers.tick(55_000); assert.match(s.text(), /Waiting for answer · 1m 16s$/);
    s.handlers.get("ui_prompt_end")!({}, s.ctx);
    const assistant = startAssistant(s); assistant.delta("final");
    assert.match(s.text(), /Working · 1m 16s$/);
    assistant.end();
    assert.match(s.text(), /Working/);
    s.handlers.get("agent_settled")!({ aborted: false }, s.ctx);
    const count = s.writes.length; t.mock.timers.tick(120_000);
    assert.equal(s.text(), ""); assert.equal(s.writes.length, count);
  } finally { s.handlers.get("session_shutdown")!({}, s.ctx); }
});

test("P0 bar: prompts before first response show their true reason without starting the elapsed clock", () => {
  const s = setup();
  try {
    s.handlers.get("agent_start")!({}, s.ctx);
    s.handlers.get("ui_prompt_start")!({ kind: "input" }, s.ctx);
    assert.match(s.text(), /^Waiting for answer · 0s$/);
    assert.equal(s.bar.snapshot!.respondedAt, undefined);
    s.handlers.get("ui_prompt_end")!({}, s.ctx); assert.equal(s.text(), "Waiting · 0s");
  } finally { s.handlers.get("session_shutdown")!({}, s.ctx); }
});

test("P0 bar: new user request rejects old assistant deltas/ends and old real tool execution starts", (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: FIXED_NOW });
  const s = setup();
  try {
    s.handlers.get("agent_start")!({}, s.ctx);
    s.handlers.get("message_start")!({ message: { role: "user" } }, s.ctx);
    const old = { role: "assistant", timestamp: Date.now(), content: [{ type: "toolCall", id: "old-tool", name: "bash" }] };
    s.handlers.get("message_start")!({ message: old }, s.ctx);
    const firstId = s.bar.snapshot!.id; t.mock.timers.tick(5000);
    s.handlers.get("message_start")!({ message: { role: "user" } }, s.ctx);
    assert.notEqual(s.bar.snapshot!.id, firstId); assert.equal(s.text(), "Waiting · 0s");
    s.handlers.get("message_update")!({ message: old, assistantMessageEvent: { type: "text_delta", delta: "late" } }, s.ctx);
    s.handlers.get("message_end")!({ message: { ...old, stopReason: "stop" } }, s.ctx);
    s.handlers.get("tool_execution_start")!({ toolCallId: "old-tool", toolName: "bash" }, s.ctx);
    t.mock.timers.tick(5000); assert.equal(s.text(), "Waiting · 5s");
    assert.equal(s.bar.snapshot!.respondedAt, undefined);
  } finally { s.handlers.get("session_shutdown")!({}, s.ctx); }
});

test("Waiting, Working and wait reasons are passed unstyled to Pi's native loader", () => {
  const s = setup();
  s.ctx.ui.theme.fg = () => { assert.fail("Visor must not apply a theme to the native loader"); };
  try {
    s.handlers.get("agent_start")!({}, s.ctx);
    startAssistant(s).delta("synthetic response");
    s.handlers.get("ui_prompt_start")!({ kind: "confirm" }, s.ctx);
    s.handlers.get("ui_prompt_end")!({}, s.ctx);
    s.handlers.get("ui_prompt_start")!({ kind: "input" }, s.ctx);
    const labels = s.messages();
    assert.equal(labels[0], "Waiting · 0s");
    assert.ok(labels.some((text) => text.startsWith("Working ·")));
    assert.ok(labels.some((text) => text.startsWith("Waiting for permission")));
    assert.ok(labels.some((text) => text.startsWith("Waiting for answer")));
    assert.ok(labels.every((text) => /^(Waiting|Working)/.test(text)));
  } finally { s.handlers.get("session_shutdown")!({}, s.ctx); }
});

for (const outcome of ["failed", "interrupted"] as const) {
  test(`P0 review host wiring: Native ${outcome} survives generic Pi completed boundary`, () => {
    const s = setup();
    try {
      s.bar.setAgyClaim(true); s.handlers.get("agent_start")!({}, s.ctx);
      const request = { requestId: "synthetic-precise-outcome", boundaryEntryId: null, revision: 1, outcome: "running" as const, phase: "thinking" as const, tools: [] };
      s.bar.onAgyRequest(request);
      const assistant = startAssistant(s); assistant.delta("synthetic response");
      s.bar.onAgyRequest({ ...request, revision: 2, outcome, phase: "idle" });
      assistant.end();
      s.handlers.get("agent_before_settle")!({ outcome: "completed", continue: false }, s.ctx);
      s.handlers.get("agent_settled")!({ aborted: false }, s.ctx);
      assert.equal(s.bar.snapshot!.outcome, outcome); assert.equal(s.text(), "");
    } finally { s.handlers.get("session_shutdown")!({}, s.ctx); }
  });
}

test("P0 bar: session boundary/shutdown cancels timers and rejects late status events", (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: FIXED_NOW });
  const s = setup();
  s.handlers.get("agent_start")!({}, s.ctx); const assistant = startAssistant(s); assistant.delta("first");
  s.handlers.get("session_tree")!({}, s.ctx); const count = s.writes.length;
  t.mock.timers.tick(5000); assistant.delta("late");
  s.handlers.get("agent_settled")!({ aborted: false }, s.ctx);
  assert.equal(s.writes.length, count); assert.equal(s.text(), "");
  s.handlers.get("session_shutdown")!({}, s.ctx); assert.equal(s.bar.snapshot, undefined);
});
