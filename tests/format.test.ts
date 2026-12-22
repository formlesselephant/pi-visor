/**
 * Pure tests: no Pi, no TUI. These cover the logic that decides what a collapsed
 * block says.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { compactResult, extractToolText, formatDurShort, formatTokensShort, renderSimpleMarkdown, themeFg, wrapPlain } from "../src/format.js";

const asResult = (text: string, details?: unknown) => ({
	content: [{ type: "text", text }],
	details,
});

test("tool text includes every text block, including codemode output after its status header", () => {
  assert.equal(extractToolText({ content: [
    { type: "image", data: "fixture" },
    { type: "text", text: "Script completed\nOutput:" },
    { type: "text", text: "" },
    { type: "text", text: "first output" },
    { type: "audio", data: "fixture" },
    { type: "text", text: "last output" },
  ] }), "Script completed\nOutput:\n\nfirst output\nlast output");
  assert.equal(extractToolText({ content: [] }), "");
  assert.equal(extractToolText({ content: [{ type: "text", text: "" }, { type: "text", text: "" }] }), "\n");
  assert.equal(extractToolText({ content: [{ type: "image", data: "fixture" }] }), "");
  assert.equal(extractToolText({ content: [null, { type: "text", text: 42 }] }), "");
});

test("plain text is not summarised — it keeps its line preview", () => {
	assert.equal(compactResult(asResult("hello\nworld"), "hello\nworld"), null);
	assert.equal(compactResult(asResult(""), ""), null);
});

test("a JSON object collapses to identity, title and state", () => {
	const value = { id: "GOL-264", title: "Compact tool output", state: "done", kind: "spec" };
	const text = JSON.stringify(value, null, 2);
	const summary = compactResult(asResult(text), text);
	assert.ok(summary);
	assert.match(summary, /GOL-264/);
	assert.match(summary, /done/);
	assert.match(summary, /spec/);
});

test("an array collapses to a count plus ids, not full descriptions", () => {
	const value = [
		{ id: "GOL-1", title: "A long title that must not appear in full", state: "open" },
		{ id: "GOL-2", title: "Another long title", state: "open" },
	];
	const text = JSON.stringify(value, null, 2);
	const summary = compactResult(asResult(text), text)!;
	assert.match(summary, /^2 items/);
	assert.match(summary, /GOL-1, GOL-2/);
	assert.ok(!summary.includes("must not appear"), "titles do not belong in a list summary");
});

test("an empty array says none", () => {
	assert.equal(compactResult(asResult("[]"), "[]"), "none");
});

test("identity wins over a nested comments array", () => {
	// ticket_get returns the ticket itself WITH a nested comments array and no
	// wrapper. Diving into the array first described the comments, not the ticket.
	const value = {
		id: "GOL-264",
		title: "Compact tool output",
		state: "done",
		comments: [{ id: "c1", body: "hi" }, { id: "c2", body: "there" }],
	};
	const text = JSON.stringify(value, null, 2);
	const summary = compactResult(asResult(text), text)!;
	assert.match(summary, /GOL-264/);
	assert.ok(!summary.startsWith("2 items"), "must describe the ticket, not its comments");
});

test("a true wrapper is unwrapped", () => {
	const value = { ticket: { id: "GOL-9", title: "Wrapped", state: "open" } };
	const text = JSON.stringify(value, null, 2);
	assert.match(compactResult(asResult(text), text)!, /GOL-9/);
});

test("truncated JSON falls back to details.result", () => {
	// The golem bridge truncates tool text at 30_000 chars and appends a marker,
	// so a large payload arrives as INVALID JSON while details.result is intact.
	const full = [{ id: "GOL-1" }, { id: "GOL-2" }, { id: "GOL-3" }];
	const truncated = `${JSON.stringify(full, null, 2).slice(0, 40)}\n… output truncated`;
	assert.throws(() => JSON.parse(truncated), "the fixture must really be invalid JSON");

	assert.equal(compactResult(asResult(truncated), truncated), null, "no details: nothing to say");
	const summary = compactResult(asResult(truncated, { ok: true, result: full }), truncated)!;
	assert.match(summary, /^3 items/);
});

test("a human label beats an opaque uuid in a list", () => {
	const value = [
		{ session_id: "01a046f4-333c-79b8-b31e-6ee71e739e00", label: "worker0" },
		{ session_id: "01a046f4-333c-79b8-b31e-6ee71e739e01", label: "worker1" },
	];
	const text = JSON.stringify(value, null, 2);
	const summary = compactResult(asResult(text), text)!;
	assert.match(summary, /worker0, worker1/);
	assert.ok(!summary.includes("01a046f4"), "uuids do not fit on the footer line");
});

test("the summary stays short enough to share the footer line", () => {
	const value = Array.from({ length: 40 }, (_, i) => ({ id: `GOL-${100 + i}` }));
	const text = JSON.stringify(value, null, 2);
	const summary = compactResult(asResult(text), text)!;
	assert.ok(summary.length <= 64, `summary was ${summary.length} chars: ${summary}`);
});

test("wrapPlain breaks on spaces and preserves paragraphs", () => {
	const wrapped = wrapPlain("one two three four five", 9);
	assert.ok(wrapped.every((l) => l.length <= 9));
	assert.equal(wrapped.join(" "), "one two three four five");
	assert.deepEqual(wrapPlain("a\n\nb", 20), ["a", "", "b"]);
});

test("wrapPlain hard-breaks a word longer than the width", () => {
	assert.ok(wrapPlain("x".repeat(25), 10).every((l) => l.length <= 10));
});

test("wrapPlain wraps wide CJK text by display width", () => {
	const wrapped = wrapPlain("你好世界测试文本", 8);
	assert.deepEqual(wrapped, ["你好世界", "测试文本"]);
});

test("renderSimpleMarkdown styles headings, bold, italic, inline code, links and fences", () => {
	const fg = (color: string, s: string) => `<${color}>${s}</${color}>`;
	const out = renderSimpleMarkdown(
		"# Title\n**bold** and *italic* and `code` and [doc](https://example.com)\n```js\nconst a = 1;\n```",
		fg,
	);
	assert.ok(out.includes("\x1b[1m<muted>Title</muted>\x1b[22m"));
	assert.ok(out.includes("\x1b[1m<muted>bold</muted>\x1b[22m"));
	assert.ok(out.includes("\x1b[3m<dim>italic</dim>\x1b[23m"));
	assert.ok(out.includes("<muted>code</muted>"));
	assert.ok(out.includes("<muted>doc</muted><dim> (https://example.com)</dim>"));
	assert.ok(out.includes("<muted>const a = 1;</muted>"));
	assert.ok(!out.includes("```"));
	assert.ok(!out.includes("**bold**"));
});

test("themeFg invokes fg as a method — Pi's fg reads instance state", () => {
	// Pi's theme is a Proxy around a Theme instance whose fg() reads
	// this.tokenAnsi. Extracting fg and calling it unbound throws on every call,
	// which used to fall into a ~60 ms loadThemeModule() fallback per themed
	// string (and still returned unstyled text). A `this`-dependent fake pins
	// the method-call contract without importing Pi.
	const theme = {
		prefix: "\x1b[90m",
		fg(this: { prefix: string }, color: string, s: string) {
			assert.equal(color, "muted");
			return `${this.prefix}${s}\x1b[39m`;
		},
	};
	const styled = themeFg({ ui: { theme } } as never, "muted", "hi");
	assert.equal(styled, "\x1b[90mhi\x1b[39m");
});

test("themeFg without a theme returns plain text instead of throwing", () => {
	assert.equal(themeFg(null, "muted", "hi"), "hi");
	assert.equal(themeFg({} as never, "muted", "hi"), "hi");
});

test("short formatters", () => {
	assert.equal(formatTokensShort(0), "0");
	assert.equal(formatTokensShort(999), "999");
	// OLD: uppercase K, and "1m5s". NEW (decision C, E / architecture §2): lowercase k; a space between units.
	assert.equal(formatTokensShort(1500), "1.5k");
	assert.equal(formatTokensShort(15_000), "15k");
	assert.equal(formatDurShort(999), "0s");
	assert.equal(formatDurShort(65_000), "1m 5s");
	assert.equal(formatDurShort(3_600_000), "1h");
	assert.equal(formatDurShort(3_900_000), "1h 5m");
});
