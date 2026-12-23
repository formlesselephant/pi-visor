import assert from "node:assert/strict";
import test from "node:test";
import * as Pi from "@earendil-works/pi-coding-agent";
import { Container, Markdown, stripTerminalSequences } from "@earendil-works/pi-tui";
import { TranscriptGrouping } from "../src/run-integration.js";
import { RunGroup } from "../src/run-group.js";
import { patchToolExecutionComponent } from "../src/tool-display.js";
import { ThinkingManager } from "../src/thinking.js";

const themeModule = await import(new URL("./modes/interactive/theme/theme.js", import.meta.resolve("@earendil-works/pi-coding-agent")).href);
Pi.initTheme("dark");
const ui = { requestRender() {} } as never;
const thinking = new ThinkingManager();
patchToolExecutionComponent();
thinking.installPatch();

const assistantMsg = (content: Array<Record<string, unknown>>, stopReason = "toolUse") =>
  ({ role: "assistant", content, stopReason, timestamp: 1000, api: "fixture", provider: "fixture", model: "fixture" }) as never;

const textBlock = (text: string) => ({ type: "text", text });
const thoughtBlock = (thinking: string) => ({ type: "thinking", thinking });
const toolBlock = (id: string, name = "bash") => ({ type: "toolCall", id, name, arguments: { command: "echo ok" } });

function makeTool(id: string) {
  const c = new Pi.ToolExecutionComponent("bash", id, { command: "echo ok" }, {}, undefined, ui, process.cwd());
  c.markExecutionStarted();
  return c;
}

test("ordinary Pi: Commentary stays outside in native Markdown, thinking-only stays grouped, and prose auto-collapses prior clean segment", () => {
  let now = 1_000;
  const chat = new Container();
  const grouping = new TranscriptGrouping(chat, () => themeModule.theme, () => {}, () => now, undefined, undefined, () => 2);
  assert.ok(grouping.install());
  try {
    grouping.begin();
    grouping.beforeMessage({ role: "user", timestamp: now });
    chat.addChild(new Pi.UserMessageComponent("do work", undefined, 2));

    // Prose 1 (native, outside)
    const p1 = new Pi.AssistantMessageComponent(assistantMsg([textBlock("Checking files first.")]));
    chat.addChild(p1);
    assert.equal(grouping.frames.length, 0);

    // Segment 1: tool 1 + tool 2 + thinking-only + tool 3
    const t1 = makeTool("t1"); chat.addChild(t1);
    t1.updateResult({ content: [{ type: "text", text: "ok 1" }], isError: false });
    const t2 = makeTool("t2"); chat.addChild(t2);
    t2.updateResult({ content: [{ type: "text", text: "ok 2" }], isError: false });
    const thinkOnly = new Pi.AssistantMessageComponent(assistantMsg([thoughtBlock("analyzing results")]));
    chat.addChild(thinkOnly);
    now += 1_500;
    const t3 = makeTool("t3"); chat.addChild(t3);
    t3.updateResult({ content: [{ type: "text", text: "ok 3" }], isError: false });

    assert.equal(grouping.frames.length, 1, "thinking-only must not split consecutive tools");
    assert.equal(grouping.frames[0].group.counts.tools, 3);
    assert.equal(grouping.frames[0].group.expanded, true);

    // Prose 2 arrives after segment 1 is idle -> segment 1 auto-collapses and closes.
    const p2 = new Pi.AssistantMessageComponent(assistantMsg([textBlock("Found the bug, patching now.")]));
    chat.addChild(p2);
    assert.equal(grouping.frames[0].group.expanded, false, "clean prior segment auto-collapses on new prose");

    // Segment 2: tool 4
    now += 500;
    const t4 = makeTool("t4"); chat.addChild(t4);
    t4.updateResult({ content: [{ type: "text", text: "patched" }], isError: false });
    assert.equal(grouping.frames.length, 2);
    assert.equal(grouping.frames[1].group.counts.tools, 1);

    // Final answer arrives -> segment 2 auto-collapses, final stays outside.
    const final = new Pi.AssistantMessageComponent(assistantMsg([textBlock("All done!")], "stop"));
    chat.addChild(final);
    grouping.finish();

    const kinds = chat.children.map((c) => c instanceof RunGroup ? `group(${c.counts.tools})` : c.constructor.name);
    assert.deepEqual(kinds, [
      "UserMessageComponent",
      "AssistantMessageComponent",
      "group(3)",
      "AssistantMessageComponent",
      "group(1)",
      "AssistantMessageComponent",
    ]);
    assert.equal(grouping.frames[0].group.expanded, false);
    assert.equal(grouping.frames[1].group.expanded, false);
    const seg1Header = stripTerminalSequences(grouping.frames[0].group.render(80)[0]).trim();
    assert.match(seg1Header, /^▸ ● 3 tools · 2s$/);
    const seg2Header = stripTerminalSequences(grouping.frames[1].group.render(80)[0]).trim();
    assert.match(seg2Header, /^▸ ● 1 tool/);
  } finally {
    grouping.dispose();
  }
});

test("AGY v2: applies immutable segment and afterContentIndex anchors to interleave native Markdown and tool groups cleanly", () => {
  const chat = new Container();
  const grouping = new TranscriptGrouping(chat, () => themeModule.theme, () => {}, () => 1_000, undefined, undefined, () => 2);
  assert.ok(grouping.install());
  try {
    grouping.begin();
    const message = assistantMsg([
      thoughtBlock("t0"),
      textBlock("Step one explanation."),
      thoughtBlock("t1"),
      textBlock("Step two explanation."),
      textBlock("Final summary."),
      toolBlock("a1"),
    ], "stop");
    // Remove synthetic toolBlock so AssistantMessageComponent holds only thinking + text blocks.
    (message as unknown as { content: unknown[] }).content.pop();
    const owner = new Pi.AssistantMessageComponent(message, true, undefined, undefined, 2);
    chat.addChild(owner);

    const request: import("../src/agy-adapter.js").RequestSnapshot = {
      requestId: "agy-v2-1",
      boundaryEntryId: "u1",
      revision: 1,
      outcome: "completed",
      phase: "idle",
      startedAt: 1_000,
      endedAt: 5_000,
      tools: [
        { toolCallId: "a1", order: 0, segment: 0, afterContentIndex: 1, toolName: "read", args: { path: "a.ts" }, status: "completed", outputText: "hello", durationMs: 20 },
        { toolCallId: "a2", order: 1, segment: 0, afterContentIndex: 1, toolName: "read", args: { path: "b.ts" }, status: "completed", outputText: "world", durationMs: 30 },
        { toolCallId: "a3", order: 2, segment: 0, afterContentIndex: 2, toolName: "bash", args: { command: "ls" }, status: "completed", outputText: "a.ts", durationMs: 40 },
        { toolCallId: "a4", order: 3, segment: 1, afterContentIndex: 3, toolName: "edit", args: { path: "b.ts" }, status: "completed", outputText: "ok", durationMs: 50 },
      ],
    };
    assert.ok(grouping.applyAgyRequest(request, owner, false, "u1"));

    const layout = chat.children.map((c) => {
      if (c instanceof RunGroup) return `group(${c.counts.tools})`;
      if (c instanceof Markdown) return `md(${stripTerminalSequences(c.render(80).join(" ")).trim()})`;
      return `owner(${stripTerminalSequences(c.render(80).join(" ")).replace(/\s+/g, " ").trim()})`;
    });
    assert.deepEqual(layout.slice(0, 4), [
      "md(Step one explanation.)",
      "group(3)",
      "md(Step two explanation.)",
      "group(1)",
    ]);
    assert.match(layout[4], /^owner\(.*Final summary\.\)$/);

    // Clean rollback removes extracted Markdown and restores all text inside owner.
    grouping.clearAgyRequests();
    assert.equal(chat.children.length, 1);
    assert.equal(chat.children[0], owner);
    const restored = stripTerminalSequences(owner.render(80).join("\n"));
    assert.match(restored, /Step one explanation\./);
    assert.match(restored, /Step two explanation\./);
    assert.match(restored, /Final summary\./);
  } finally {
    grouping.dispose();
  }
});

test("top-level spacing: tight below gray boxes, exactly one blank row everywhere else", () => {
  const chat = new Container();
  const grouping = new TranscriptGrouping(chat, () => themeModule.theme, () => {}, () => 1_000, undefined, undefined, () => 2);
  assert.ok(grouping.install());
  try {
    grouping.begin();
    const userMsg = new Pi.UserMessageComponent("hello", undefined, 2);
    grouping.beforeMessage({ role: "user", timestamp: 1_000 });
    chat.addChild(userMsg);

    // Thought directly below user gray box followed by a tool -> adopted into RunGroup, sitting flush under user gray box.
    const thoughtOnly = new Pi.AssistantMessageComponent(assistantMsg([thoughtBlock("thinking")], "stop"), true, undefined, undefined, 2);
    chat.addChild(thoughtOnly);

    const t1 = makeTool("s1");
    chat.addChild(t1);
    t1.updateResult({ content: [{ type: "text", text: "ok" }], isError: false });

    // Prose below tool bar -> 1 blank row.
    const prose = new Pi.AssistantMessageComponent(assistantMsg([textBlock("Summary text.")], "stop"), true, undefined, undefined, 2);
    chat.addChild(prose);

    // Another tool bar directly below prose -> 1 blank row above tool bar.
    const t2 = makeTool("s2");
    chat.addChild(t2);
    t2.updateResult({ content: [{ type: "text", text: "ok" }], isError: false });

    const rendered = chat.render(80);
    const plain = rendered.map(stripTerminalSequences);
    const firstToolsRow = plain.findIndex((line) => line.includes("1 tool"));
    const proseRow = plain.findIndex((line) => line.includes("Summary text."));
    const secondToolsRow = plain.findIndex((line, idx) => idx > proseRow && line.includes("1 tool"));

    assert.ok(firstToolsRow > 0);
    // Adopted leading thought lives inside RunGroup; RunGroup sits flush beneath user gray box.
    assert.ok(/\x1b\[(?:4[0-9]|10[0-9]|48;)/.test(rendered[firstToolsRow - 1]), "tool bar with adopted leading thought sits flush beneath user gray box");
    // Exactly one blank row between first tool bar and prose.
    assert.equal(plain[proseRow - 1].trim(), "");
    // Exactly one blank row between prose and second tool bar.
    assert.equal(plain[secondToolsRow - 1].trim(), "");
    assert.ok(plain[secondToolsRow - 2].includes("Summary text."));

    // Standalone thought directly below user gray box (no following tool) -> flush below gray box, 1 blank row before prose.
    const userMsgStandalone = new Pi.UserMessageComponent("think only", undefined, 2);
    grouping.beforeMessage({ role: "user", timestamp: 1_500 });
    chat.addChild(userMsgStandalone);
    const standaloneThought = new Pi.AssistantMessageComponent(assistantMsg([thoughtBlock("solo")], "stop"), true, undefined, undefined, 2);
    chat.addChild(standaloneThought);
    const soloProse = new Pi.AssistantMessageComponent(assistantMsg([textBlock("Solo reply.")], "stop"), true, undefined, undefined, 2);
    chat.addChild(soloProse);

    const renderedSolo = chat.render(80);
    const plainSolo = renderedSolo.map(stripTerminalSequences);
    const soloThoughtRow = plainSolo.findIndex((line) => line.includes("● Thought"));
    const soloProseRow = plainSolo.findIndex((line) => line.includes("Solo reply."));
    assert.ok(soloThoughtRow > 0);
    assert.ok(/\x1b\[(?:4[0-9]|10[0-9]|48;)/.test(renderedSolo[soloThoughtRow - 1]), "standalone thought sits flush beneath user gray box");
    assert.equal(plainSolo[soloProseRow - 1].trim(), "");
    assert.ok(plainSolo[soloProseRow - 2].includes("● Thought"));

    // Empty toolCall-only AssistantMessageComponent between gray box and tool bar must still sit tight.
    const userMsg2 = new Pi.UserMessageComponent("OK", undefined, 2);
    grouping.beforeMessage({ role: "user", timestamp: 2_000 });
    chat.addChild(userMsg2);
    const toolOnlyMsg = new Pi.AssistantMessageComponent(
      assistantMsg([{ type: "toolCall", id: "s3", name: "read", arguments: {} } as unknown as { type: string }], "toolUse"),
      true,
      undefined,
      "",
      2,
    );
    chat.addChild(toolOnlyMsg);
    const t3 = makeTool("s3");
    chat.addChild(t3);
    t3.updateResult({ content: [{ type: "text", text: "ok" }], isError: false });

    const rendered2 = chat.render(80);
    const plain2 = rendered2.map(stripTerminalSequences);
    const okRow = plain2.findIndex((line) => line.includes("OK"));
    const thirdToolsRow = plain2.findIndex((line, idx) => idx > okRow && line.includes("1 tool"));
    assert.ok(okRow >= 0 && thirdToolsRow > okRow);
    assert.ok(
      /\x1b\[(?:4[0-9]|10[0-9]|48;)/.test(rendered2[thirdToolsRow - 1]),
      "tool bar sits flush beneath user gray box even when preceded by empty toolCall-only assistant message",
    );
  } finally {
    grouping.dispose();
  }
});

test("user interrupt (steering/follow-up) collapses prior clean tool group immediately or after its last in-flight tool completes", () => {
  const chat = new Container();
  const grouping = new TranscriptGrouping(chat, () => themeModule.theme, () => {}, () => 1_000, undefined, undefined, () => 2);
  assert.ok(grouping.install());
  try {
    grouping.begin();
    grouping.beforeMessage({ role: "user", timestamp: 1_000 });
    chat.addChild(new Pi.UserMessageComponent("first", undefined, 2));

    // Case 1: completed tool still open when user sends a follow-up.
    const t1 = makeTool("u1");
    chat.addChild(t1);
    t1.updateResult({ content: [{ type: "text", text: "done" }], isError: false });
    const firstGroup = grouping.frames[0].group;
    assert.equal(firstGroup.expanded, true);

    grouping.beforeMessage({ role: "user", timestamp: 2_000 });
    chat.addChild(new Pi.UserMessageComponent("interrupt 1", undefined, 2));
    assert.equal(firstGroup.expanded, false, "completed tool group auto-collapses on user boundary");

    // Case 2: in-flight tool finishes after user interrupts.
    const t2 = makeTool("u2");
    chat.addChild(t2);
    const secondGroup = grouping.frames[1].group;
    assert.equal(secondGroup.expanded, true);

    grouping.beforeMessage({ role: "user", timestamp: 3_000 });
    chat.addChild(new Pi.UserMessageComponent("interrupt 2", undefined, 2));
    assert.equal(secondGroup.expanded, true, "still-running tool group stays visible until completion");
    t2.updateResult({ content: [{ type: "text", text: "finished" }], isError: false });
    assert.equal(secondGroup.expanded, false, "deferred collapse triggers once last in-flight tool finishes");
  } finally {
    grouping.dispose();
  }
});
