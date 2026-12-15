/**
 * The thinking block: one managed line, expandable, with a hitbox of its own.
 *
 * The hitbox tests are the important ones. The thought line lives inside an
 * AssistantMessageComponent that ALSO contains the assistant's text reply, so a
 * click target chosen carelessly makes the whole reply toggle the thought block.
 */
import assert from "node:assert/strict";
import { before, test } from "node:test";
import { ThinkingManager } from "../src/thinking.js";
import { TurnBar } from "../src/turn-bar.js";
import { Container, MouseRegion, Text } from "@earendil-works/pi-tui";

let Pi: typeof import("@earendil-works/pi-coding-agent") | null = null;
try {
	Pi = await import("@earendil-works/pi-coding-agent");
	Pi.initTheme();
} catch {
	Pi = null;
}
const skip = Pi ? false : "pi-coding-agent unavailable";

before(async () => {
	if (!Pi) return;
	const noop = () => {};
	const stub = new Proxy(
		{ on: noop, off: noop, registerTool: noop },
		{ get: (t, p) => (p in t ? (t as Record<string, unknown>)[p as string] : noop), set: () => true },
	);
	const { default: visor } = await import("../index.js");
	visor(stub as never);
});

const WIDTH = 100;
const THINKING = "First work out which component owns the rows.\n\nThen map the click back to it.";
const REPLY = "A click arrives as raw coordinates in a character grid.";

type Message = { role: string; content: Array<Record<string, unknown>> };
const withThinking: Message = {
	role: "assistant",
	content: [{ type: "thinking", thinking: THINKING }, { type: "text", text: REPLY }],
};
const withoutThinking: Message = { role: "assistant", content: [{ type: "text", text: REPLY }] };

type Amc = {
	invalidate(): void;
	render(w: number): string[];
	updateContent(m: Message, streaming: boolean): void;
	isStreaming: boolean;
	setExpanded(v: boolean): void;
	expanded: boolean;
	contentContainer: { children: unknown[] };
	__visorHasThinking?: boolean;
	__visorThinking?: string;
	__visorThoughtLine?: boolean;
};

function build(message?: Message): Amc {
	const C = (Pi as unknown as { AssistantMessageComponent: new (m: unknown) => unknown }).AssistantMessageComponent;
	return new C(message) as Amc;
}

const strip = (s: string) =>
	s.replace(/\[[0-9;]*m/g, "").replace(/\]133;[A-Z]/g, "").trim();
const lines = (c: Amc) => c.render(WIDTH).map(strip).filter((l) => l !== "");

test("the expansion contract is installed for ctrl+O", { skip }, () => {
	// Pi's setToolsExpanded walks chatContainer's TOP-LEVEL children only, so the
	// message component itself must carry setExpanded or ctrl+O cannot reach the
	// thought line nested inside it.
	const proto = (Pi as unknown as { AssistantMessageComponent: { prototype: Record<string, unknown> } })
		.AssistantMessageComponent.prototype;
	assert.equal(proto.__visorThinkExpandable, true);
	assert.equal(typeof proto.setExpanded, "function");
});

test("a thinking run collapses to a single upright managed line without duplicate install", { skip }, () => {
	const c = build(withThinking);
	const raw = c.render(WIDTH);
	const out = lines(c);
	const thought = out.filter((l) => l.includes("Thought"));
	assert.equal(thought.length, 1, `expected exactly one Thought line, got:\n${out.join("\n")}`);
	assert.match(thought[0], /^● Thought · ~\d+ out$/, "unknown duration is omitted; character-derived tokens are explicitly estimated");
	assert.ok(!raw.some((l) => l.includes("\x1b[3m")), "thought header and body must stay upright (no italics)");
	assert.ok(!out.some((l) => l.includes("First work out")), "raw thinking must not leak when collapsed");
	assert.ok(out.some((l) => l.includes("A click arrives")), "the reply is always visible");
});

test("two ordinary Pi messages with identical single-block summaries keep independent slots", { skip }, () => {
	const one = build(structuredClone(withThinking));
	const two = build(structuredClone(withThinking));
	const headers = (c: Amc) => lines(c).filter((line) => /^● Thought\b/.test(line));
	assert.equal(headers(one).length, 1);
	assert.deepEqual(headers(one), headers(two));
	const tree = new Container(); tree.addChild(one as never); tree.addChild(two as never);
	assert.equal(tree.render(WIDTH).map(strip).filter((line) => /^● Thought\b/.test(line)).length, 2);
	one.setExpanded(true);
	assert.match(lines(one).join("\n"), /First work out/);
	assert.doesNotMatch(lines(two).join("\n"), /First work out/);
	assert.match(lines(two).join("\n"), /A click arrives/);
});

test("only native thinking slots are replaced, never the body, a terminal Text or another MouseRegion", { skip }, () => {
	const c = build();
	const container = (c as unknown as { contentContainer: Container }).contentContainer;
	const addChild = container.addChild;
	const foreign = new MouseRegion(new Text("Synthetic separate mouse target", 0, 0), () => ({ handled: true }));
	container.addChild = function (child) {
		addChild.call(this, child);
		// This is a suffix outside the native message content layout, just like the error row.
		if (child instanceof Text) addChild.call(this, foreign);
	};
	const message = { ...structuredClone(withThinking), stopReason: "aborted", errorMessage: "Thinking-related synthetic terminal notice" };
	message.content.push({ type: "thinking", thinking: "Synthetic second thought" });
	const saved = structuredClone(message);
	c.updateContent(message, false);
	const slots = container.children.filter((child) => (child as { __visorThoughtLine?: boolean }).__visorThoughtLine);
	assert.equal(slots.length, 1);
	assert.equal(container.children[1], slots[0], "the first native thinking slot is retained");
	assert.equal(container.children.at(-1), foreign);
	assert.match(lines(c).join("\n"), /Thinking-related synthetic terminal notice/);
	assert.match(lines(c).join("\n"), /A click arrives/);
	assert.deepEqual(message, saved);
});

test("live thinking keeps counting even though resolveSnap synthesises a snapshot", { skip }, () => {
	// Real-host regression: while thinking streams, content already has thinking text, so synthesizeSnap() returns a
	// non-null { tokens } snapshot. Liveness must come from the active interval, not from `snap === null`.
	const calls: Array<[string, string]> = [];
	const manager = new ThinkingManager();
	const realNow = Date.now;
	let now = 2_000_000;
	Date.now = () => now;
	manager.ctx = { ui: { theme: { fg: (role: string, text: string) => { calls.push([role, text]); return text; } } } } as never;
	const message = { role: "assistant", id: "live-thought", content: [{ type: "thinking", thinking: "planning the answer" }] };
	const owner = build();
	assert.ok(manager.installPatch());
	try {
		manager.trackMessageUpdate("thinking_start", undefined, message, 0);
		manager.trackMessageUpdate("thinking_delta", "planning the answer", message, 0);
		owner.updateContent(message, true);
		const snap = manager.resolveSnap(message);
		assert.ok(snap, "live streaming already exposes a synthesised snapshot with token counts");
		assert.equal(manager.isLiveForMessage(message), true);

		now += 4000;
		calls.length = 0;
		assert.match(lines(owner)[0], /^● Thinking · 4s/);
		assert.ok(calls.some(([role, text]) => role === "text" && text === "●"));
		assert.ok(calls.some(([role, text]) => role === "text" && text === "Thinking"));
		now += 500;
		assert.match(lines(owner)[0], /^● Thinking · 4s/, "the chat prefix does not alternate");
		assert.ok(calls.some(([role, text]) => role === "muted" && text.includes("4s")));

		// Freezing on text output stops both the blink and the clock, with owner.isStreaming still true.
		manager.trackMessageUpdate("text_delta", "the answer", message, 1);
		now += 30_000;
		calls.length = 0;
		const frozen = lines(owner)[0];
		assert.match(frozen, /^● Thought · 4s/, `frozen thought is static at its frozen duration: ${frozen}`);
		assert.ok(calls.some(([role, text]) => role === "dim" && text === "●"));
		assert.ok(calls.some(([role, text]) => role === "text" && text === "Thought"));
		assert.ok(calls.some(([role, text]) => role === "muted" && text.includes("4s")));
	} finally {
		manager.uninstallPatch();
		Date.now = realNow;
	}
});

test("live thinking survives a shallow-copied streaming message without id", { skip }, () => {
	// Pi streams a fresh object per update. During thinking it may carry no id/messageId, so an identity/ID match
	// would report "not my message" and freeze the light. Liveness must come from the interval, not object identity.
	const calls: Array<[string, string]> = [];
	const manager = new ThinkingManager();
	const realNow = Date.now;
	let now = 3_000_000;
	Date.now = () => now;
	manager.ctx = { ui: { theme: { fg: (role: string, text: string) => { calls.push([role, text]); return text; } } } } as never;
	const started = { role: "assistant", content: [{ type: "thinking", thinking: "plan" }] };
	const copy = { role: "assistant", content: [{ type: "thinking", thinking: "plan" }] };
	const owner = build();
	assert.ok(manager.installPatch());
	try {
		manager.trackMessageUpdate("thinking_start", undefined, started, 0);
		owner.updateContent(started, true);
		manager.trackMessageUpdate("thinking_delta", "plan", copy, 0);
		owner.updateContent({ ...copy }, true);
		assert.equal(manager.msgRef, copy, "the delta re-points msgRef at the newest streaming object");
		now += 5000;
		calls.length = 0;
		const line = lines(owner)[0];
		assert.match(line, /^● Thinking · 5s/, `a copied streaming message still counts: ${line}`);
		assert.ok(calls.some(([role, text]) => role === "text" && text === "●"), "the live dot is solid text colour");

		// Freezing on body output must still stop it immediately.
		manager.trackMessageUpdate("text_delta", "answer", copy, 1);
		now += 20_000;
		const frozen = lines(owner)[0];
		assert.match(frozen, /^● Thought · 5s/, `frozen after body output: ${frozen}`);
	} finally {
		manager.uninstallPatch();
		Date.now = realNow;
	}
});

test("a frozen thought turns static while the body keeps streaming", { skip }, () => {
	// Real-host regression: AssistantMessageComponent.isStreaming stays true while the answer text streams, so a
	// frozen thinking interval must not stay live just because the owner is streaming.
	const calls: Array<[string, string]> = [];
	const base = (Pi as unknown as { theme?: unknown }).theme;
	void base;
	const manager = new ThinkingManager();
	const realNow = Date.now;
	let now = 1_000_000;
	Date.now = () => now;
	manager.ctx = { ui: { theme: { fg: (role: string, text: string) => { calls.push([role, text]); return text; } } } } as never;
	const owner = build();
	assert.ok(manager.installPatch());
	const message = { role: "assistant", id: "thought-freeze", content: [{ type: "thinking", thinking: "plan" }] };
	try {
		manager.trackMessageUpdate("thinking_start", undefined, message, 0);
		manager.trackMessageUpdate("thinking_delta", "abcdefgh", message, 0);
		now += 3000;
		owner.updateContent(message, true);
		const live = lines(owner)[0];
		assert.match(live, /^● Thinking · 3s/, `active thought keeps counting while thinking: ${live}`);

		// The body starts streaming: the interval freezes even though owner.isStreaming is still true.
		manager.trackMessageUpdate("text_delta", "the answer", message, 1);
		assert.equal(manager.active, false);
		const snap = manager.resolveSnap(message);
		assert.ok(snap, "the frozen interval exposes a snapshot");
		now += 60_000;
		calls.length = 0;
		assert.equal(owner.isStreaming, true);
		const frozen = lines(owner)[0];
		assert.match(frozen, /^● Thought · 3s/, `frozen thought is static and stops counting: ${frozen}`);
		assert.ok(!frozen.includes("Thinking"), "a frozen thought never claims to be thinking");
		assert.deepEqual(calls.filter(([, text]) => text === "●"), [["dim", "●"]], "the static dot is dim, not a blinking warning dot");
		assert.deepEqual(calls.filter(([role]) => role === "warning"), [], "a frozen thought has no yellow animation state");
		assert.equal(lines(owner)[0], frozen, "re-rendering does not advance a frozen duration");
	} finally {
		manager.uninstallPatch();
		Date.now = realNow;
	}
});

test("Pi component binds the stream before the first text and reactivates the next thinking interval without touching history", { skip }, (t) => {
	t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 4_000_000 });
	const manager = new ThinkingManager();
	const chat = new Container();
	const render = () => chat.render(WIDTH).map(strip).filter(Boolean);
	const frames: string[][] = [];
	assert.ok(manager.installPatch());
	const bar = new TurnBar(manager);
	const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
	const ctx = { ui: {} };
	bar.install({ on: (name: string, fn: never) => handlers.set(name, fn) } as never);
	bar.bindNativeHost({ ensure() {}, release() {}, repaint: () => frames.push(render()) });
	handlers.get("agent_start")!({}, ctx);
	try {
		const history = build({ role: "assistant", content: [{ type: "thinking", thinking: "past" }] });
		chat.addChild(history);
		const owner = build();
		chat.addChild(owner);
		let message: Message = { role: "assistant", content: [] };
		manager.beginMessage(message);
		owner.updateContent({ ...message }, true);
		const update = (type: string, index: number, delta?: string) => {
			manager.trackMessageUpdate(type, delta, message, index);
			owner.updateContent({ ...message, content: [...message.content] }, true);
		};
		message = { ...message, content: [{ type: "thinking", thinking: "" }] };
		update("thinking_start", 0);
		message = { ...message, content: [{ type: "thinking", thinking: "first live block" }] };
		update("thinking_delta", 0, "first live block");
		assert.deepEqual(render(), ["● Thought · ~1 out", "● Thinking · 0s · ~4 out"]);
		// A history refresh while streaming must still get only its own data.
		history.updateContent({ role: "assistant", content: [{ type: "thinking", thinking: "past" }] }, false);
		const installedLine = owner.contentContainer.children.find((child) => (child as { __visorThoughtLine?: boolean }).__visorThoughtLine);
		t.mock.timers.tick(500);
		assert.deepEqual(frames.at(-1), ["● Thought · ~1 out", "● Thinking · 0s · ~4 out"]);
		assert.ok(owner.contentContainer.children.includes(installedLine), "clock repaints the existing ThoughtLine without updateContent");
		t.mock.timers.tick(500);
		update("thinking_end", 0);
		assert.match(lines(owner)[0], /^● Thought · 1s/);
		for (let i = 0; i < 4; i++) t.mock.timers.tick(500); // not part of either thinking interval
		message.content.push({ type: "thinking", thinking: "" });
		manager.trackMessageUpdate("thinking_start", undefined, message, 1);
		assert.equal(manager.resolveSnap(message)?.durMs, 1_000, "the same message still has its prior frozen snapshot");
		owner.updateContent(message, true);
		assert.match(lines(owner)[0], /^● Thinking · 1s/, "new block reactivates before its first delta despite cached prior interval");
		update("thinking_end", 0); // a boundary for the first block must not end the second
		assert.match(lines(owner)[0], /^● Thinking · 1s/);
		message.content[1].thinking = "next";
		update("thinking_delta", 1, "next");
		t.mock.timers.tick(1_000);
		assert.match(lines(owner)[0], /^● Thinking · 2s · ~5 out$/);
		message = { ...message, content: [...message.content, { type: "text", text: "body" }] };
		update("text_delta", 2, "body");
		assert.deepEqual(render(), ["● Thought · ~1 out", "● Thought · 2s · ~5 out", "body"]);
		assert.equal(owner.isStreaming, true);
		t.mock.timers.tick(5_500);
		assert.deepEqual(frames.at(-1), render(), "body streaming keeps the same frozen line");
		manager.finalizeMessage(message);
		owner.updateContent({ ...message }, false);
		assert.match(lines(owner)[0], /^● Thought · 2s · ~5 out$/);
	} finally {
		bar.dispose();
		manager.uninstallPatch();
	}
});

test("expanding reveals upright dim reasoning without italics", { skip }, () => {
	const c = build(withThinking);
	c.setExpanded(true);
	const raw = c.render(WIDTH);
	const out = lines(c);
	assert.ok(out.some((l) => l.includes("First work out")), `reasoning missing:\n${out.join("\n")}`);
	assert.ok(out.some((l) => l.includes("Then map the click")), "later paragraphs must survive");
	assert.ok(!raw.some((l) => l.includes("\x1b[3m")), "expanded thinking must not use italic escapes");
	assert.ok(!out.some((l) => l.includes("(ctrl+o)")), "ctrl+o hint is removed");
});

test("collapsing again restores the single line", { skip }, () => {
	const c = build(withThinking);
	c.setExpanded(true);
	c.setExpanded(false);
	assert.ok(!lines(c).some((l) => l.includes("First work out")));
});

test("a message without thinking is inert", { skip }, () => {
	// ctrl+O visits every message. Toggling one with nothing to show would rebuild
	// the whole transcript for no reason.
	const c = build(withoutThinking);
	assert.equal(!!c.__visorHasThinking, false);
	c.setExpanded(true);
	assert.equal(c.expanded, false);
});

test("the click target is the thought line, never the whole message", { skip }, () => {
	// The regression: AssistantMessageComponent spans the thought line AND the
	// reply, so marking IT as the click target made every reply row toggle
	// thinking. Only the line itself may carry the marker.
	const c = build(withThinking);
	assert.notEqual(c.__visorThoughtLine, true, "the message must not be a click target");

	const line = c.contentContainer.children.find(
		(k) => (k as { __visorThoughtLine?: boolean })?.__visorThoughtLine === true,
	) as { render(w: number): string[]; expanded: boolean; setExpanded(v: boolean): void } | undefined;
	assert.ok(line, "the thought line must be a click target");

	// Its rows are its own, and far fewer than the message's.
	const own = line.render(WIDTH).length;
	assert.equal(own, 1, "a collapsed thought line occupies exactly one row");
	assert.ok(c.render(WIDTH).length > own, "the message spans more rows than the line");

	// Toggling through the line drives the same state ctrl+O uses.
	line.setExpanded(true);
	assert.equal(c.expanded, true);
	assert.ok(line.expanded);
});

test("the native placeholder is replaced, never duplicated", { skip }, () => {
	// Pi wraps the hidden label in a MouseRegion (no `.text` of its own), so a
	// text-only scan missed it and every message rendered both the managed
	// line and the native label.
	const out = lines(build(withThinking));
	assert.ok(!out.some((l) => l === "Thinking..."), `native label leaked:\n${out.join("\n")}`);
	assert.equal(out.filter((l) => l.includes("Thought")).length, 1);
});

test("a custom hidden label is replaced too", { skip }, () => {
	// Shape match, not label-text match: hiddenThinkingLabel is customizable.
	const C = (Pi as unknown as { AssistantMessageComponent: new (...a: unknown[]) => unknown }).AssistantMessageComponent;
	const c = new C(withThinking, false, undefined, "Reflecting…") as Amc;
	const out = lines(c);
	assert.ok(!out.some((l) => l.includes("Reflecting")), `custom label leaked:\n${out.join("\n")}`);
	assert.equal(out.filter((l) => l.includes("Thought")).length, 1);
});

test("thinking intervals freeze at body and tool boundaries and exclude execution/wait duration", () => {
	const manager = new ThinkingManager();
	const originalNow = Date.now;
	let now = 1_000;
	Date.now = () => now;
	try {
		const message = { id: "msg-1", content: [{ type: "thinking", thinking: "plan" }] };
		manager.trackMessageUpdate("thinking_start", undefined, message, 0);
		now = 1_750;
		manager.trackMessageUpdate("thinking_delta", "plan", message, 0);
		manager.freezeForBoundary(message); // e.g. tool_execution_start / permission wait
		assert.equal(manager.isActive, false);
		assert.equal(manager.pendingSnap?.durMs, 750);
		now = 10_000; // tool/wait time must not be counted
		manager.trackMessageUpdate("thinking_start", undefined, message, 2);
		now = 10_200;
		manager.trackMessageUpdate("text_start", undefined, message, 3);
		assert.equal(manager.pendingSnap?.durMs, 950);
		assert.equal(manager.isActive, false);
	} finally { Date.now = originalNow; }
});

test("live interval identity survives replacement of the assistant message object", () => {
	const manager = new ThinkingManager();
	const first = { id: "replace-1", content: [{ type: "thinking", thinking: "x" }] };
	manager.trackMessageUpdate("thinking_start", undefined, first, 0);
	const replacement = { id: "replace-1", content: [{ type: "thinking", thinking: "xy" }] };
	assert.equal(manager.isLiveForMessage(replacement), true);
	manager.trackMessageUpdate("thinking_delta", "y", replacement, 0);
	assert.equal(manager.pendingSnap?.tokens, 0, "small streaming text may round to zero estimated tokens");
	manager.finalizeMessage(replacement);
	assert.equal(manager.isActive, false);
});

test("historical or untracked thinking without measured interval keeps token estimate but has no duration", () => {
	const manager = new ThinkingManager();
	const snap = manager.resolveSnap({ content: [{ type: "thinking", thinking: "some historical thought" }] });
	assert.equal(snap?.durMs, undefined);
	assert.ok((snap?.tokens ?? 0) > 0);
	const stream = { id: "delta-without-start", content: [{ type: "thinking", thinking: "delta" }] };
	manager.trackMessageUpdate("thinking_delta", "delta", stream, 0);
	assert.equal(manager.pendingSnap?.durMs, undefined, "a delta without a real start event cannot invent 0s");
});

test("an expanded thought line owns the rows its reasoning occupies", { skip }, () => {
	const c = build(withThinking);
	c.setExpanded(true);
	const line = c.contentContainer.children.find(
		(k) => (k as { __visorThoughtLine?: boolean })?.__visorThoughtLine === true,
	) as { render(w: number): string[] };
	assert.ok(line.render(WIDTH).length > 1, "expanded reasoning must be inside the clickable line");
});
