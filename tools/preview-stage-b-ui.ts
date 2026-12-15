import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { mkdir, writeFile } from "node:fs/promises";
import * as Pi from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { RunGroup } from "../src/run-group.js";
import type { RunTheme } from "../src/run-style.js";
import { patchToolExecutionComponent } from "../src/tool-display.js";

const themeModule = await import(new URL("./modes/interactive/theme/theme.js", import.meta.resolve("@earendil-works/pi-coding-agent")).href);

/** One Run, rendered before and after its last tool settles. No TUI, provider, or persisted session. */
export function renderStageBPreview(themeName: "dark" | "light", width: 80 | 120) {
  Pi.initTheme(themeName);
  patchToolExecutionComponent();
  const current = themeModule.theme as RunTheme;
  const roleCalls: Array<readonly [string, string]> = [];
  const theme: RunTheme = {
    fg(role, text) { roleCalls.push([role, text]); return current.fg(role, text); },
    bg: current.bg.bind(current), bold: current.bold.bind(current),
  };
  const timestamp = new Date(2026, 10, 18, 10, 4, 12).getTime();
  const group = new RunGroup({ index: 1, live: true, timestamp, durationMs: 6000 }, () => theme, true);
  const mount = (id: string, command: string) => {
    const tool = new Pi.ToolExecutionComponent("bash", id, { command }, {}, undefined, { requestRender() {} } as never, process.cwd());
    const child = group.addTool(tool);
    tool.setArgsComplete();
    tool.markExecutionStarted();
    return { tool, child };
  };
  const finish = (entry: ReturnType<typeof mount>, text: string, isError: boolean, durationMs: number) => {
    entry.child.setMetadata({ timing: { durationMs } });
    entry.tool.updateResult({ content: [{ type: "text", text }], isError });
  };
  finish(mount("preview-success", "printf success"), "success", false, 1000);
  finish(mount("preview-failed", "exit 2"), "Exit code: 2", true, 2000);
  group.addCommentary(new Pi.AssistantMessageComponent({
    role: "assistant", content: [{ type: "text", text: "Check the result before continuing." }],
  } as never));
  const active = mount("preview-running", "sleep 12");
  const working = group.render(width).slice();
  finish(active, "finished", false, 4000);
  group.setMetadata({ live: false, outcome: "completed", durationMs: 10000 });
  const completed = group.render(width).slice();
  return { working, completed, roleCalls, theme: current };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const output = new URL("../review/stage-b-ui/", import.meta.url);
  await mkdir(output, { recursive: true });
  for (const theme of ["dark", "light"] as const) for (const width of [80, 120] as const) {
    const { working, completed } = renderStageBPreview(theme, width);
    const ansi = [`${theme} / ${width} columns — same Run before and after completion`, "", ...working, "", ...completed].join("\n") + "\n";
    await writeFile(new URL(`${theme}-${width}.ansi`, output), ansi);
    await writeFile(new URL(`${theme}-${width}.txt`, output), stripTerminalSequences(ansi));
  }
}
