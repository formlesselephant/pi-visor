import assert from "node:assert/strict";
import test from "node:test";
import * as Pi from "@earendil-works/pi-coding-agent";
import { Container, Spacer, Text, stripTerminalSequences, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { RunGrouping, groupingForMode } from "../src/run-integration.js";
import { StatusGroup, isLongStatusMessage } from "../src/status-group.js";
import { isVisorGap } from "../src/top-level-spacing.js";

const themeModule = await import(new URL("./modes/interactive/theme/theme.js", import.meta.resolve("@earendil-works/pi-coding-agent")).href);
Pi.initTheme("dark");

class ThemedText extends Text {
  constructor(private readonly build: () => string, paddingX = 1, paddingY = 0) {
    super(build(), paddingX, paddingY);
  }
  override invalidate(): void {
    this.setText(this.build());
    super.invalidate();
  }
}

function makeFakeMode() {
  const chatContainer = new Container();
  const mode: Record<string, any> = {
    chatContainer,
    outputPad: 2,
    ui: { requestRender() {}, notify() {}, theme: themeModule.theme },
    sessionManager: { getSessionId: () => "sess-status-test", getBranch: () => [], getCwd: () => process.cwd() },
    lastStatusSpacer: undefined as Spacer | undefined,
    lastStatusText: undefined as ThemedText | undefined,
    lastStatusMessage: "",
    handleEvent: async () => {},
    addMessageToChat: () => {},
    renderSessionItems: () => {},
    addCustomEntryToChat: () => {},
    showStatus(message: string) {
      const children = this.chatContainer.children;
      const last = children.length > 0 ? children[children.length - 1] : undefined;
      const secondLast = children.length > 1 ? children[children.length - 2] : undefined;
      if (last && secondLast && last === this.lastStatusText && secondLast === this.lastStatusSpacer) {
        this.lastStatusMessage = message;
        this.lastStatusText.invalidate();
        this.ui.requestRender();
        return;
      }
      const spacer = new Spacer(1);
      this.lastStatusMessage = message;
      const text = new ThemedText(() => themeModule.theme.fg("dim", this.lastStatusMessage), 1, 0);
      this.chatContainer.addChild(spacer);
      this.chatContainer.addChild(text);
      this.lastStatusSpacer = spacer;
      this.lastStatusText = text;
      this.ui.requestRender();
    },
  };
  return mode;
}

function clickAt(x: number, y: number, width: number, height: number): TuiMouseEvent {
  return {
    type: "click",
    button: "left",
    x,
    y,
    screenX: x,
    screenY: y,
    width,
    height,
    shift: false,
    alt: false,
    ctrl: false,
  } as unknown as TuiMouseEvent;
}

const LONG_STATUS = [
  '- T001 "浏览器实测": stopped; deepseek-v4.1-flash high',
  '- T002 "逻辑复核": accepted; deepseek-v4.1-flash high',
  '- T003 "汇率切换": accepted; deepseek-v4.1-flash high',
  '- T004 "多标签合并": running; deepseek-v4.1-flash high',
  "Up to 6 at a time; $0.00000 in total at API prices.",
].join("\n");

test("isLongStatusMessage enforces 4-line threshold and ignores trailing newlines", () => {
  assert.equal(isLongStatusMessage(""), false);
  assert.equal(isLongStatusMessage("   \n\n  "), false);
  assert.equal(isLongStatusMessage("one line"), false);
  assert.equal(isLongStatusMessage("line 1\nline 2\nline 3"), false);
  assert.equal(isLongStatusMessage("line 1\nline 2\nline 3\n\n"), false);
  assert.equal(isLongStatusMessage("line 1\nline 2\nline 3\nline 4"), true);
  assert.equal(isLongStatusMessage("line 1\r\nline 2\r\nline 3\r\nline 4\r\n"), true);
});

test("StatusGroup renders expanded with guide & Collapse footer, collapses to 1-line preview, and respects manual click", () => {
  const spacer = new Spacer(1);
  const text = new Text(LONG_STATUS, 1, 0);
  const group = new StatusGroup(LONG_STATUS, [spacer, text], () => themeModule.theme, true);

  assert.equal(group.expanded, true);
  assert.equal(group.lineCount, 5);

  const openLines = group.render(80).map(stripTerminalSequences);
  assert.match(openLines[0], /^▾ ● Status · 5 lines/);
  assert.match(openLines[1], /^│ - T001/);
  assert.match(openLines.at(-1)!, /^▴ Collapse/);

  // Click bottom Collapse footer -> collapses & sets manualOverride
  assert.equal(group.handleMouse(clickAt(2, openLines.length - 1, 80, openLines.length))?.handled, true);
  assert.equal(group.expanded, false);

  const collapsedLines = group.render(80).map(stripTerminalSequences);
  assert.equal(collapsedLines.length, 1);
  assert.match(collapsedLines[0], /^▸ ● Status · 5 lines · - T001/);

  // Click header -> re-expands; subsequent setAutoExpanded(false) must NOT collapse because manualOverride is true
  assert.equal(group.handleMouse(clickAt(2, 0, 80, 1))?.handled, true);
  assert.equal(group.expanded, true);
  group.setAutoExpanded(false);
  assert.equal(group.expanded, true, "manual toggle overrides later auto-collapse");
});

test("showStatus: <= 3 lines stay flat; >= 4 lines wrap expanded then auto-collapse on subsequent activity", () => {
  const mode = makeFakeMode();
  const grouping = new RunGrouping();
  grouping.capture(mode, mode.ui);
  const controller = groupingForMode(mode)!;
  assert.ok(controller);

  try {
    // 1. Short status (<= 3 lines) stays flat
    mode.showStatus("Reloaded extensions.\n2 loaded.");
    assert.equal(mode.chatContainer.children.some((c: unknown) => c instanceof StatusGroup), false);

    // 2. Long status (>= 4 lines) following short status (in-place update) wraps into StatusGroup, starts expanded
    mode.showStatus(LONG_STATUS);
    const sg1 = mode.chatContainer.children.find((c: unknown): c is StatusGroup => c instanceof StatusGroup);
    assert.ok(sg1, "long status wrapped into StatusGroup");
    assert.equal(sg1.expanded, true, "starts expanded so user can read immediately");

    // 3. Subsequent short status mutates mode.lastStatusMessage, auto-collapses sg1, and does NOT corrupt sg1's text
    mode.showStatus("Short follow-up notice");
    assert.equal(sg1.expanded, false, "older StatusGroup auto-collapses when a newer status arrives");
    sg1.setManualExpanded(true);
    const sg1Text = sg1.render(80).map(stripTerminalSequences).join("\n");
    assert.match(sg1Text, /T001/, "StatusGroup retains its snapshot message independent of mode.lastStatusMessage");
    assert.equal(sg1Text.includes("Short follow-up notice"), false);

    // 4. Another long status auto-collapses on next assistant message
    mode.showStatus(LONG_STATUS);
    const sg2 = mode.chatContainer.children.filter((c: unknown): c is StatusGroup => c instanceof StatusGroup).at(-1)!;
    assert.ok(sg2 && sg2 !== sg1);
    assert.equal(sg2.expanded, true);

    const prose = new Pi.AssistantMessageComponent(
      { role: "assistant", content: [{ type: "text", text: "Done!" }], stopReason: "stop", timestamp: 2000 } as never,
      true,
      undefined,
      undefined,
      2,
    );
    mode.chatContainer.addChild(prose);
    assert.equal(sg2.expanded, false, "auto-collapses when assistant message arrives");

    // 5. Long status auto-collapses on next user turn (boundary)
    mode.showStatus(LONG_STATUS);
    const sg3 = mode.chatContainer.children.filter((c: unknown): c is StatusGroup => c instanceof StatusGroup).at(-1)!;
    assert.equal(sg3.expanded, true);
    mode.chatContainer.addChild(new Pi.UserMessageComponent("next prompt", undefined, 2));
    assert.equal(sg3.expanded, false, "auto-collapses on next user turn");

    // 6. Long status auto-collapses on finish()
    mode.showStatus(LONG_STATUS);
    const sg4 = mode.chatContainer.children.filter((c: unknown): c is StatusGroup => c instanceof StatusGroup).at(-1)!;
    assert.equal(sg4.expanded, true);
    controller.finish();
    assert.equal(sg4.expanded, false, "auto-collapses on turn settlement");
  } finally {
    grouping.dispose();
  }
});

test("StatusGroup integrates with /visor controls, TopLevelSpacing, and clean dispose() unwrap", () => {
  const mode = makeFakeMode();
  const grouping = new RunGrouping();
  grouping.capture(mode, mode.ui);
  const controller = groupingForMode(mode)!;

  // Directly below a gray box (UserMessageComponent) -> 0 blank rows (no VisorGap)
  mode.chatContainer.addChild(new Pi.UserMessageComponent("check status", undefined, 2));
  mode.showStatus(LONG_STATUS);
  mode.chatContainer.render(80);
  const sgIndexAfterUser = mode.chatContainer.children.findIndex((c: unknown) => c instanceof StatusGroup);
  assert.ok(sgIndexAfterUser > 0);
  assert.equal(isVisorGap(mode.chatContainer.children[sgIndexAfterUser - 1]), false, "tight below gray box");

  // After non-gray-box content -> TopLevelSpacing inserts 1 VisorGap before StatusGroup
  mode.chatContainer.addChild(new Pi.AssistantMessageComponent(
    { role: "assistant", content: [{ type: "text", text: "Middle reply" }], stopReason: "stop", timestamp: 2000 } as never,
    true,
    undefined,
    undefined,
    2,
  ));
  mode.showStatus(LONG_STATUS);
  mode.chatContainer.render(80);
  const groups = mode.chatContainer.children.filter((c: unknown): c is StatusGroup => c instanceof StatusGroup);
  assert.equal(groups.length, 2);
  const secondIdx = mode.chatContainer.children.indexOf(groups[1]);
  assert.equal(isVisorGap(mode.chatContainer.children[secondIdx - 1]), true, "1 blank row after non-gray-box");

  // /visor toggle / close / open / errors
  assert.equal(groups[0].expanded, false);
  assert.equal(groups[1].expanded, true);
  assert.equal(controller.controlGroups("toggle"), 1);
  assert.equal(groups[1].expanded, false, "/visor toggle collapses latest StatusGroup");
  assert.equal(controller.controlGroups("open"), 2);
  assert.equal(groups[0].expanded, true);
  assert.equal(groups[1].expanded, true);
  assert.equal(controller.controlGroups("errors"), 2);
  assert.equal(groups[0].expanded, false);
  assert.equal(groups[1].expanded, false);

  // dispose() restores original [spacer, text] flat into chatContainer
  grouping.dispose();
  assert.equal(mode.chatContainer.children.some((c: unknown) => c instanceof StatusGroup), false);
  assert.equal(mode.chatContainer.children.some((c: unknown) => isVisorGap(c as never)), false);
  assert.equal(mode.chatContainer.children.filter((c: unknown) => c instanceof ThemedText).length, 2);
});

test("long showWarning and showError stay outside active RunGroup, fold into semantic StatusGroup, and integrate with /visor errors", () => {
  const mode = makeFakeMode();
  mode.showWarning = function (message: string) {
    this.chatContainer.addChild(new Spacer(1));
    this.chatContainer.addChild(new ThemedText(() => themeModule.theme.fg("warning", `Warning: ${message}`), 1, 0));
  };
  mode.showError = function (message: string) {
    this.chatContainer.addChild(new Spacer(1));
    this.chatContainer.addChild(new ThemedText(() => themeModule.theme.fg("error", `Error: ${message}`), this.outputPad, 0));
  };

  const grouping = new RunGrouping();
  grouping.capture(mode, mode.ui);
  const controller = groupingForMode(mode)!;

  try {
    controller.begin();
    const tool = new Pi.ToolExecutionComponent("bash", "t1", { command: "echo hi" }, {}, undefined, { requestRender() {} } as never, process.cwd());
    mode.chatContainer.addChild(tool);
    assert.equal(controller.frames.length, 1);

    const longWarning = "Rate limit approached\nRetry 1/3 failed\nRetry 2/3 failed\nFalling back to secondary endpoint";
    const longError = "Connection error\nAttempt 1: ECONNRESET\nAttempt 2: ECONNRESET\nAttempt 3: ECONNRESET";

    mode.showWarning(longWarning);
    mode.showError(longError);

    // Neither notice enters the active RunGroup
    assert.equal(controller.frames[0].group.entries.length, 1);

    const groups = mode.chatContainer.children.filter((c: unknown): c is StatusGroup => c instanceof StatusGroup);
    assert.equal(groups.length, 2);
    const [warnGroup, errGroup] = groups;
    assert.equal(warnGroup.kind, "warning");
    assert.equal(errGroup.kind, "error");
    assert.equal(warnGroup.expanded, false, "warning auto-collapsed when error arrived");
    assert.equal(errGroup.expanded, true, "latest error starts expanded");

    assert.match(stripTerminalSequences(warnGroup.render(80)[0]), /^▸ ● Warning · 4 lines · Rate limit approached/);
    const errOpen = errGroup.render(80).map(stripTerminalSequences);
    assert.match(errOpen[0], /^▾ ✗ Error · 4 lines/);
    assert.match(errOpen[1], /^│ Connection error/);
    assert.match(errOpen.at(-1)!, /^▴ Collapse/);

    // /visor errors expands error StatusGroup and collapses warning StatusGroup
    errGroup.setManualExpanded(false);
    warnGroup.setManualExpanded(true);
    controller.controlGroups("errors");
    assert.equal(warnGroup.expanded, false);
    assert.equal(errGroup.expanded, true);

    // dispose() unwraps cleanly back to original [spacer, text] pairs
    grouping.dispose();
    assert.equal(mode.chatContainer.children.some((c: unknown) => c instanceof StatusGroup), false);
    assert.equal(mode.chatContainer.children.filter((c: unknown) => c instanceof ThemedText).length, 2);
  } finally {
    grouping.dispose();
  }
});

test("TopLevelSpacing preserves AssistantMessageComponent leading blank row directly below a user prompt", () => {
  const mode = makeFakeMode();
  const grouping = new RunGrouping();
  grouping.capture(mode, mode.ui);

  try {
    mode.chatContainer.addChild(new Pi.UserMessageComponent("direct question", undefined, 2));
    const reply = new Pi.AssistantMessageComponent(
      { role: "assistant", content: [{ type: "text", text: "Direct answer without tools or thought." }], stopReason: "stop", timestamp: 2000 } as never,
      true,
      undefined,
      undefined,
      2,
    );
    mode.chatContainer.addChild(reply);
    mode.chatContainer.render(80);

    const firstInner = (reply as unknown as { contentContainer?: { children?: Array<{ constructor?: { name?: string }; lines?: number }> } }).contentContainer?.children?.[0];
    assert.equal(firstInner?.constructor?.name, "Spacer");
    assert.equal(firstInner?.lines, 1, "native leading Spacer(1) must not be zeroed out below gray box");
    assert.equal(stripTerminalSequences(reply.render(80)[0]).trim(), "", "first rendered row of prose stays blank");
  } finally {
    grouping.dispose();
  }
});
