import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import * as Pi from "@earendil-works/pi-coding-agent";
import { Container, stripTerminalSequences, visibleWidth, type Component } from "@earendil-works/pi-tui";
import { TranscriptGrouping, type TranscriptMessage } from "../src/run-integration.js";
import { RequestLifecycle, type ActivitySnapshot } from "../src/request-lifecycle.js";
import { FOOTER_TYPE, TurnFooterStore, decodeFooter, footerKey, type FooterData, type FooterEntry } from "../src/turn-footer.js";

const themeModule = await import(new URL("./modes/interactive/theme/theme.js", import.meta.resolve("@earendil-works/pi-coding-agent")).href);
Pi.initTheme("dark");
const user = (text = "synthetic user") => ({ role: "user", content: text, timestamp: 1000 });
const answer = (text = "synthetic final", stopReason = "stop") => ({ role: "assistant", content: [{ type: "text", text }], stopReason, timestamp: 2000,
  api: "synthetic", provider: "synthetic", model: "synthetic", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
const terminal = (id: number, outcome: ActivitySnapshot["outcome"] = "completed", durationMs: number | null = 12000): ActivitySnapshot => ({
  id, source: "pi", phase: "idle", submittedAt: 500, ...(durationMs === null ? {} : { respondedAt: 1000 }), endedAt: 1000 + (durationMs ?? 0), outcome,
});

/** Real SessionManager, native body components and production footer store/grouping. No provider or real sessions. */
function view(initial = Pi.SessionManager.inMemory("/synthetic"), pad = 2) {
  const scope = { manager: initial, pad }; const chat = new Container(); const notices: string[] = [];
  const store = new TurnFooterStore({
    sessionKey: () => scope.manager.getSessionId(), branch: () => scope.manager.getBranch() as FooterEntry[],
    append: (data) => { scope.manager.appendCustomEntry(FOOTER_TYPE, data); },
  });
  const grouping = new TranscriptGrouping(chat, () => themeModule.theme, (message) => notices.push(message), () => 1000,
    undefined, store, () => scope.pad);
  assert.ok(grouping.install());
  const paint = (message: any, id?: string): Component | undefined => {
    grouping.beforeMessage(message);
    if (message.role === "user") { chat.addChild(new Pi.UserMessageComponent(message.content, undefined, scope.pad)); return; }
    if (message.role !== "assistant") return;
    const body = new Pi.AssistantMessageComponent(message, false, undefined, undefined, scope.pad, [], id);
    chat.addChild(body); grouping.bindFooterMessage(message, id);
    for (const block of message.content) if (block.type === "toolCall") {
      const tool = new Pi.ToolExecutionComponent("fixture_hold", block.id, {}, {}, undefined, { requestRender() {} } as never, "/synthetic");
      chat.addChild(tool); tool.updateResult({ content: [{ type: "text", text: "synthetic tool output" }], isError: false });
    }
    grouping.endAssistant(body, message); return body;
  };
  return {
    scope, chat, store, grouping, notices,
    begin(id: number) { grouping.begin(); grouping.beginActivity(id); },
    user(message = user()) { const id = scope.manager.appendMessage(message as never); paint(message, id); return message; },
    assistant(message = answer()) { const body = paint(message); const id = scope.manager.appendMessage(message as never); grouping.bindFooterMessage(message, id); return { message, id, body: body! }; },
    settle(state = terminal(1)) { const fence = store.fence(state.id); grouping.finish(); grouping.completeActivity(state, fence); },
    replay() {
      grouping.rebuilding++;
      try {
        chat.clear(); const entries = scope.manager.buildContextEntries(); const meta = new Map(); const items: TranscriptMessage[] = [];
        for (const entry of entries) {
          if (entry.type === "message") { items.push(entry.message as TranscriptMessage); meta.set(entry.message, { id: entry.id }); }
          else if (entry.type === "custom") items.push(entry as unknown as TranscriptMessage);
        }
        grouping.prepareRebuild(items, meta);
        const records = new Map(store.records().map((record) => [record.entryId, record]));
        for (const entry of entries) {
          if (entry.type === "message") paint(entry.message, entry.id);
          else if (entry.type === "custom" && records.has(entry.id)) grouping.mountFooter(records.get(entry.id)!);
        }
      } finally { grouping.rebuilding--; }
    },
    text(width = 80) { return chat.render(width).map(stripTerminalSequences).join("\n"); },
    dispose() { grouping.dispose(); },
  };
}

test("A: completed no-tool rounds keep both permanent footers during a later active round and repeated renders", () => {
  const v = view();
  try {
    v.begin(1); v.user(); const first = v.assistant(); v.settle();
    v.begin(2); v.user(user("second"));
    assert.match(first.body.render(80).map(stripTerminalSequences).join("\n"), /Completed · 12s/);
    assert.equal(v.store.records().length, 1);
    v.assistant(answer("second final")); v.settle(terminal(2, "completed", 72000));
    for (const width of [80, 120, 80]) {
      assert.equal((v.text(width).match(/Completed ·/g) ?? []).length, 2);
      assert.match(v.text(width), /Completed · 1m 12s/);
    }
    v.replay(); v.replay(); assert.equal((v.text().match(/Completed ·/g) ?? []).length, 2);
    assert.equal(v.store.records().length, 2); assert.deepEqual(v.notices, []);
  } finally { v.dispose(); }
});

test("A: Commentary → tool → Commentary → tool → final → settled has only one final footer; clock includes every stage", () => {
  let now = 0; const lifecycle = new RequestLifecycle(() => now); const v = view();
  try {
    lifecycle.start(); v.begin(lifecycle.snapshot!.id); v.user(); now = 1000; lifecycle.response("writing");
    for (let i = 0; i < 2; i++) {
      const commentary = answer(`synthetic Commentary ${i}`);
      v.assistant(commentary); lifecycle.piEnd("stop"); now += 5000;
      // Even stop is not settlement; later text+toolCall must never become an independent Completed.
      v.assistant({ ...answer(`synthetic mixed ${i}`, "toolUse"), content: [{ type: "text", text: `synthetic mixed ${i}` },
        { type: "toolCall", id: `tool-${i}`, name: "fixture_hold", arguments: {} }] } as any);
      now += 7000; lifecycle.piEnd("toolUse");
      assert.equal(v.store.records().length, 0); assert.doesNotMatch(v.text(), /Completed ·/);
    }
    const final = v.assistant(answer("synthetic final after two tools")); now += 3000;
    lifecycle.piEnd("stop"); assert.equal(v.store.records().length, 0);
    lifecycle.settle(false); v.settle(lifecycle.snapshot!);
    assert.equal(v.store.records().length, 1); const record = v.store.records()[0];
    assert.equal(record.data.target.kind, "answer"); assert.equal(record.data.target.entryId, final.id);
    assert.equal(record.data.durationMs, 27000);
    assert.equal((v.text().match(/Completed · 27s/g) ?? []).length, 1);
    assert.doesNotMatch(v.grouping.frames[0].group.render(80).map(stripTerminalSequences).join("\n"), /Completed · 27s/);
  } finally { v.dispose(); }
});

for (const outcome of ["failed", "cancelled", "interrupted", "unknown"] as const) {
  test(`A: no-body ${outcome} uses a durable user/terminal marker, with unknown response time omitted`, () => {
    const v = view();
    try {
      v.begin(1); v.user(); const boundary = v.scope.manager.getBranch().at(-1)!;
      v.settle(terminal(1, outcome, null)); v.settle(terminal(1, outcome, null));
      const records = v.store.records(); assert.equal(records.length, 1);
      assert.deepEqual(records[0].data.target, { kind: "terminal", entryId: boundary.id });
      assert.equal(records[0].data.durationMs, undefined); assert.equal(v.grouping.frames.length, 0);
      assert.equal(v.chat.children.filter((c) => c instanceof Pi.AssistantMessageComponent).length, 0);
      const before = v.text(); v.replay(); assert.equal(v.text(), before);
      assert.doesNotMatch(before, / · 0s/); assert.equal(v.chat.children.length, 2, "only user and a plain footer, no extra card/Run");
    } finally { v.dispose(); }
  });
}

test("A: mixed text+toolCall or an empty error supersedes Commentary; never attaches to an earlier stop message", () => {
  for (const message of [
    { ...answer("mixed", "toolUse"), content: [{ type: "text", text: "mixed" }, { type: "toolCall", id: "mixed", name: "fixture_hold", arguments: {} }] },
    { ...answer("", "error"), content: [], errorMessage: "synthetic terminal failure" },
  ]) {
    const v = view();
    try {
      v.begin(1); v.user(); const old = v.assistant(answer("not final Commentary"));
      const end = v.assistant(message as any); v.settle(terminal(1, "failed"));
      const record = v.store.records()[0]; assert.equal(record.data.target.entryId, end.id); assert.equal(record.data.target.kind, "terminal");
      assert.doesNotMatch(old.body.render(80).map(stripTerminalSequences).join("\n"), /Failed ·/);
      assert.equal((v.text().match(/Failed · 12s/g) ?? []).length, 1);
      v.replay(); assert.equal((v.text().match(/Failed · 12s/g) ?? []).length, 1);
    } finally { v.dispose(); }
  }
});

test("A: padding follows the native body, not terminal Markdown indentation, at 80/120 and after padding changes", () => {
  for (const pad of [0, 2, 4, 7]) for (const text of ["plain final", "- list final\n  - nested final", "> quote final", "```ts\nconst final = 1;\n```", "paragraph final\n\n- end list"]) {
    const v = view(undefined, pad);
    try {
      v.begin(1); v.user(); const result = v.assistant(answer(text)); v.settle();
      for (const width of [80, 120, 80]) {
        const lines = result.body.render(width).map(stripTerminalSequences); const footer = lines.at(-1)!;
        assert.equal(footer.search(/\S/), pad); assert.equal(footer.trim(), "Completed · 12s");
        assert.ok(visibleWidth(footer) <= width); assert.equal(lines.filter((line) => line.includes("Completed ·")).length, 1);
      }
      (result.body as Pi.AssistantMessageComponent).setOutputPad(pad + 1);
      assert.equal(stripTerminalSequences(result.body.render(80).at(-1)!).search(/\S/), pad + 1);
    } finally { v.dispose(); }
  }
});

test("A: same settled target is idempotent; distinct final entry on the same user boundary is not mistaken for a duplicate", () => {
  const v = view();
  try {
    v.begin(1); const boundary = v.user(); const first = v.assistant(); v.settle(); v.settle();
    assert.equal(v.store.records().length, 1);
    v.begin(2); const second = v.assistant(answer("distinct later final on same boundary")); v.settle(terminal(2, "completed", 5000));
    assert.equal(v.store.records().length, 2);
    const records = v.store.records(); assert.equal(records[0].data.boundaryEntryId, records[1].data.boundaryEntryId);
    assert.notEqual(footerKey(records[0].data), footerKey(records[1].data));
    // Conflicting duplicate facts for the identical target retain the original immutable result.
    v.scope.manager.appendCustomEntry(FOOTER_TYPE, { ...records[0].data, outcome: "failed", durationMs: 999999 });
    assert.equal(v.store.records().length, 2); assert.equal(v.store.records()[0].data.durationMs, 12000);
    assert.equal(v.store.records()[0].data.outcome, "completed");
    assert.ok(boundary); assert.notEqual(first.id, second.id);
  } finally { v.dispose(); }
});

test("A: append notification reentry and post-persist throw cannot duplicate a durable footer", () => {
  const manager = Pi.SessionManager.inMemory("/synthetic"); const u = user(), a = answer(); manager.appendMessage(u as never);
  let writes = 0; let store: TurnFooterStore;
  store = new TurnFooterStore({ sessionKey: () => manager.getSessionId(), branch: () => manager.getBranch() as FooterEntry[], append(data) {
    writes++; manager.appendCustomEntry(FOOTER_TYPE, data);
    store.commit(terminal(1), u, a, store.fence(1)); throw new Error("synthetic listener after persisted append");
  } });
  store.begin(1); manager.appendMessage(a as never);
  assert.ok(store.commit(terminal(1), u, a, store.fence(1)));
  assert.ok(store.commit(terminal(1), u, a, store.fence(1))); assert.equal(writes, 1); assert.equal(store.records().length, 1);
});

test("A: stale session, branch, target, activity or cancelled generation fails closed before append", () => {
  for (const change of ["session", "branch", "target", "activity", "cancel"] as const) {
    const v = view();
    try {
      v.begin(1); const u = v.user(); const a = v.assistant(); const fence = v.store.fence(1);
      if (change === "session") v.scope.manager = Pi.SessionManager.inMemory("/other");
      if (change === "branch") v.scope.manager.branch(v.scope.manager.getBranch().find((e) => e.type === "message" && e.message.role === "user")!.id);
      if (change === "target") v.user(user("new boundary"));
      if (change === "activity") v.store.begin(2);
      if (change === "cancel") v.grouping.cancelActivity();
      assert.equal(v.store.commit(terminal(1), u, a.message, fence), undefined); assert.equal(v.store.records().length, 0);
    } finally { v.dispose(); }
  }
});

test("A: branch-only recovery excludes abandoned footers, then restores shared/selected ancestry exactly", () => {
  const v = view();
  try {
    v.begin(1); v.user(); const first = v.assistant(); v.settle(); const shared = v.scope.manager.getLeafId()!;
    v.begin(2); v.user(user("branch A")); v.assistant(answer("branch A final")); v.settle(terminal(2)); const aLeaf = v.scope.manager.getLeafId()!;
    v.scope.manager.branch(shared); v.grouping.cancelActivity(); v.replay();
    assert.equal(v.store.records().length, 1); assert.doesNotMatch(v.text(), /branch A final/);
    v.begin(3); v.user(user("branch B")); v.assistant(answer("branch B final")); v.settle(terminal(3));
    assert.equal(v.store.records().length, 2); assert.doesNotMatch(v.text(), /branch A final/);
    v.scope.manager.branch(aLeaf); v.grouping.cancelActivity(); v.replay();
    assert.equal(v.store.records().length, 2); assert.match(v.text(), /branch A final/); assert.doesNotMatch(v.text(), /branch B final/);
    assert.equal(v.store.records()[0].data.target.entryId, first.id);
  } finally { v.dispose(); }
});

test("A: corrupt, unknown-schema, non-finite and cross-boundary metadata is invisible; old history is not migrated", () => {
  const v = view();
  try {
    const u = v.user(); const a = v.assistant(); const entries = v.scope.manager.getBranch();
    const data: FooterData = { schemaVersion: 1, boundaryEntryId: entries[0].id, target: { kind: "answer", entryId: a.id }, outcome: "completed" };
    for (const invalid of [null, [], {}, { ...data, schemaVersion: 2 }, { ...data, durationMs: -1 }, { ...data, durationMs: Infinity },
      { ...data, outcome: "running" }, { ...data, target: { kind: "answer", entryId: "missing" } }]) v.scope.manager.appendCustomEntry(FOOTER_TYPE, invalid);
    const count = v.scope.manager.getEntries().length; v.replay(); v.replay();
    assert.equal(v.store.records().length, 0); assert.equal(v.scope.manager.getEntries().length, count);
    assert.doesNotMatch(v.text(), /Completed|schemaVersion|pi-visor:turn-footer/);
    v.user(user("other user")); v.scope.manager.appendCustomEntry(FOOTER_TYPE, data); v.replay();
    assert.equal(v.store.records().length, 0); assert.doesNotMatch(v.text(), /Completed/); assert.ok(u);
    assert.equal(decodeFooter({ ...data, durationMs: NaN }), undefined);
  } finally { v.dispose(); }
});

test("A: actual SDK custom entries serialize UI facts but never alter model messages/projection or assistant content", () => {
  const v = view();
  try {
    v.begin(1); v.user(); const a = v.assistant(); const body = JSON.stringify(a.message);
    const messages = JSON.stringify(v.scope.manager.buildSessionContext().messages);
    const projection = JSON.stringify(v.scope.manager.buildSessionProjection().messages);
    v.settle();
    assert.equal(JSON.stringify(a.message), body); assert.equal(JSON.stringify(v.scope.manager.buildSessionContext().messages), messages);
    assert.equal(JSON.stringify(v.scope.manager.buildSessionProjection().messages), projection);
    const entry = v.scope.manager.getBranch().at(-1)!; assert.equal(entry.type, "custom");
    assert.deepEqual(decodeFooter(JSON.parse(JSON.stringify((entry as any).data))), v.store.records()[0].data);
    assert.equal(v.chat.children.filter((c) => c.constructor.name === "CustomEntryComponent").length, 0);
    const count = v.scope.manager.getEntries().length; for (let i = 0; i < 3; i++) v.text(); assert.equal(v.scope.manager.getEntries().length, count);
  } finally { v.dispose(); }
});

test("A: real synthetic JSONL → dispose all view/store instances → open from disk recovers frozen multi-round and no-body footers", async () => {
  const root = await mkdtemp(join(tmpdir(), "visor-footer-disk-")); let current: ReturnType<typeof view> | undefined;
  try {
    current = view(Pi.SessionManager.create(root, root), 4);
    current.begin(1); current.user(); const old = current.assistant(); current.settle(terminal(1, "completed", 72000));
    current.begin(2); current.user(user("cancelled before response")); current.settle(terminal(2, "cancelled", null));
    current.begin(3); current.user(user("failed before response"));
    current.assistant({ ...answer("", "error"), content: [], errorMessage: "synthetic disk terminal failure" } as any);
    current.settle(terminal(3, "failed", null));
    const file = current.scope.manager.getSessionFile()!; const before = current.text(); const records = current.store.records().map((r) => r.data);
    const bytes = await readFile(file, "utf8"); assert.equal(bytes.trim().split("\n").filter((s) => JSON.parse(s).customType === FOOTER_TYPE).length, 3);
    const oldMessage = old.message;
    current.dispose(); current = undefined;
    // A new manager parses actual disk bytes; neither old store nor component maps are reused.
    const reopened = Pi.SessionManager.open(file, root);
    const recoveredAnswer = reopened.getBranch().find((e) => e.id === old.id);
    assert.ok(recoveredAnswer?.type === "message"); assert.notEqual(recoveredAnswer.message, oldMessage);
    current = view(reopened, 4); current.replay();
    assert.deepEqual(current.store.records().map((r) => r.data), records); assert.equal(current.text(), before);
    assert.match(current.text(), /Completed · 1m 12s/); assert.match(current.text(), /Cancelled/); assert.match(current.text(), /Failed/);
    assert.doesNotMatch(current.text(), /Cancelled ·|Failed ·/);
    current.begin(4); current.user(user("active after reopen")); assert.match(current.text(), /Completed · 1m 12s/);
    assert.equal(await readFile(file, "utf8").then((s) => s.split("\n").filter((line) => line.includes(FOOTER_TYPE)).length), 3);
  } finally { current?.dispose(); await rm(root, { recursive: true, force: true }); }
});
