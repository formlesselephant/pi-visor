/** Synthetic Gate 2 scenes rendered through production RunGroup and actual Pi tool components. */
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Pi from "@earendil-works/pi-coding-agent";
import { getCapabilities, setCapabilities, stripTerminalSequences } from "@earendil-works/pi-tui";
import { RunGroup } from "../../src/run-group.js";
import type { RunMetadata } from "../../src/run-group.js";
import { patchToolExecutionComponent, unpatchToolExecutionComponent } from "../../src/tool-display.js";
import { formatEndSummary } from "../../src/format.js";
import { ThinkingManager } from "../../src/thinking.js";

const themeModule = await import(new URL("./modes/interactive/theme/theme.js", import.meta.resolve("@earendil-works/pi-coding-agent")).href);
export interface GateScene { name: string; lines: string[]; plain: string[] }
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";

export async function renderGate2(width: number, themeName = "dark"): Promise<GateScene[]> {
  Pi.initTheme(themeName);
  const now = Date.now;
  const capabilities = getCapabilities();
  setCapabilities({ ...capabilities, images: null });
  const start = new Date(2026, 10, 16, 10, 4, 12).getTime();
  Date.now = () => start + 72_000;
  const scenes: GateScene[] = [];
  const groups: RunGroup[] = [];
  const theme = () => themeModule.theme;
  const ui = { requestRender() {} } as never;
  const cwd = await mkdtemp(join(tmpdir(), "visor-gate2-"));
  patchToolExecutionComponent();
  const add = (name: string, lines: string[]) => scenes.push({ name, lines, plain: lines.map((l) => stripTerminalSequences(l).trimEnd()) });
  const group = (metadata: Partial<RunMetadata> = {}, expanded = true) => {
    const result = new RunGroup({ index: 1, timestamp: start, durationMs: 72_000, ...metadata }, theme, expanded);
    groups.push(result); return result;
  };
  const tool = (name: string, args: unknown, text?: string, error = false, definition?: ConstructorParameters<typeof Pi.ToolExecutionComponent>[4]) => {
    const component = new Pi.ToolExecutionComponent(name, `gate-${name}`, args, { showImages: true }, definition, ui, cwd);
    component.setArgsComplete();
    if (text !== undefined) component.updateResult({ content: [{ type: "text", text }], isError: error });
    return component;
  };
  try {
    for (const [name, phase] of [["Working", "working"], ["Waiting for permission", "waiting_permission"], ["Waiting for answer", "waiting_answer"]] as const) {
      const run = group({ live: true, phase });
      const active = tool("bash", { command: "npm run check" });
      // These scenes show a call already dispatched, including waits inside the call.
      active.markExecutionStarted();
      run.addTool(active, { timing: {} });
      add(name, run.render(width));
    }
    const completed = group({ tokens: { input: 1_200, cache: 12_000, cacheWrite: 2_000, output: 320 }, tasks: { done: 3, total: 8 } }, false);
    completed.addTool(tool("bash", { command: "npm test" }, "All checks passed"), { timing: { durationMs: 8_000 } });
    add("Completed (collapsed, tasks + usage)", completed.render(width));
    const failed = group({ outcome: "failed" });
    const failedView = failed.addTool(tool("bash", { command: "npm test" }, "Assertion failed: expected 2, received 1\nExit code: 1", true), { timing: { durationMs: 8_000 } });
    failedView.setExpanded(true);
    add("Failed (expanded error)", failed.render(width));
    const cancelled = group({ outcome: "cancelled" });
    cancelled.addTool(tool("bash", { command: "sleep 30" }, "Cancelled"), { stopped: true, timing: { durationMs: 8_000 } });
    add("Cancelled", cancelled.render(width));

    // Execute the real native edit tool against a disposable synthetic file, not a handcrafted diff string.
    await writeFile(join(cwd, "example.ts"), "export const enabled = false;\n");
    const args = { path: "example.ts", edits: [{ oldText: "false", newText: "true" }] };
    const definition = Pi.createEditToolDefinition(cwd);
    const edit = tool("edit", args, undefined, false, definition);
    const result = await definition.execute("gate-edit", args, undefined, undefined, { cwd } as never);
    edit.updateResult({ ...result, isError: false });
    const diff = group();
    diff.addTool(edit, { timing: { durationMs: 8_000 } }).setExpanded(true);
    add("Native edit diff", diff.render(width));

    const image = tool("read", { path: "pixel.png" }, undefined, false, Pi.createReadToolDefinition(cwd));
    image.updateResult({ content: [{ type: "image", mimeType: "image/png", data: png }], isError: false });
    const images = group();
    images.addTool(image, { timing: {} }).setExpanded(true);
    // Allow Pi's image preparation promise to invalidate the actual native component before rendering.
    await new Promise((resolve) => setTimeout(resolve, 30));
    add("Native image (text-terminal fallback)", images.render(width));

    const truncated = group();
    truncated.addTool(tool("bash", { command: "find src -type f" }, "src/main.ts\nsrc/model.ts\n(output truncated)"), { timing: { durationMs: 8_000 } }).setExpanded(true);
    add("Truncated output", truncated.render(width));
    const errors = group();
    errors.addTool(tool("bash", { command: "echo ok" }, "ok"), { timing: { durationMs: 8_000 } });
    errors.addTool(tool("bash", { command: "exit 2" }, "Permission denied\nExit code: 2", true), { timing: { durationMs: 8_000 } });
    errors.openErrors();
    add("/visor errors", errors.render(width));

    add("No-tool lightweight summary", [theme().fg("dim", formatEndSummary({ outcome: "completed", durationMs: 72_000, input: 1_200, output: 320 }))]);
    const thinking = new ThinkingManager();
    const snapshot = thinking.resolveSnap({ content: [{ type: "thinking", thinking: "Synthetic reasoning. ".repeat(240) }] });
    add("Historical thinking (unknown time, estimated tokens)", [thinking.buildLine(snapshot, {})]);
    return scenes;
  } finally {
    for (const run of groups) run.clear();
    unpatchToolExecutionComponent();
    setCapabilities(capabilities);
    Date.now = now;
    await rm(cwd, { recursive: true, force: true });
  }
}
