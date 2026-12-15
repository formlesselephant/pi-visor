import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { renderGate2 } from "./fixtures/ui-gate2.js";
import { RunGroup } from "../src/run-group.js";
import { ToolExecutionComponent } from "@earendil-works/pi-coding-agent";
import { statusBlock, statusParts } from "../src/run-status.js";
import { groupFooter } from "../src/tool-view.js";

for (const themeName of ["dark", "light"]) {
  for (const width of [80, 120]) {
    test(`UI Gate 2: ${width} columns, ${themeName}, real production render matches submitted snapshots`, async () => {
      const scenes = await renderGate2(width, themeName);
      const output = scenes.map((scene) => `## ${scene.name}\n${scene.plain.join("\n")}`).join("\n\n") + "\n";
      // Preserve the original Gate 2 fixture; account for approved failure prefixes and removal of Run title clocks.
      const gate2 = await readFile(new URL(`./fixtures/ui-gate2/${width}.txt`, import.meta.url), "utf8");
      assert.equal(output, gate2.replace("▾ ● Run 1 · Failed", "▾ ✗ Run 1 · Failed")
        .replace("│ ● Bash(npm test)", "│ ✗ Bash(npm test)")
        .replace("│ ● Bash(exit 2)", "│ ✗ Bash(exit 2)")
        .replace(/^(.*\bRun 1 · .+?) +10:04:12$/gm, "$1"));
      assert.equal(scenes.length, 12);
      for (const scene of scenes) {
        assert.ok(scene.lines.every((line) => visibleWidth(line) <= width), scene.name);
        if (scene.plain[0].includes("Run 1")) {
          assert.equal(scene.plain.filter((line) => line.includes("10:04:12")).length, 0, "no Run wall clock");
          const expanded = scene.plain[0].startsWith("▾");
          assert.equal(scene.plain.filter((line) => line.includes("Collapse")).length, expanded ? 1 : 0);
          if (expanded) {
            assert.ok(scene.plain.at(-1)!.startsWith("▴ Collapse"), "footer arrow aligns with header at column zero");
            assert.ok(scene.plain.slice(1, -1).every((line) => line.startsWith("│")), "guide connects both arrows across metadata, content and blank rows");
          } else assert.ok(scene.plain.every((line) => !line.startsWith("│")), "collapsed frame has no guide");
        }
      }
      for (const required of ["Working", "Waiting for permission", "Waiting for answer", "Completed", "Failed", "Cancelled", "8s", "1m 12s", "1.2k", "~1.3k", "-1 export", "+1 export", "[image/png]", "(output truncated)", "(errors only)"]) {
        assert.ok(output.includes(required), required);
      }
      assert.ok(!/recovered|restored|\bnotes?\b|ctrl\+|1\.00s|8\.00s/i.test(output));
      const errors = scenes.find((scene) => scene.name === "/visor errors")!;
      assert.ok(!errors.plain.some((line) => line.includes("echo ok")), "errors view excludes successful tools, not their aggregate count");
      assert.equal(scenes.find((scene) => scene.name.startsWith("No-tool"))!.lines.length, 1);
    });
  }
}

test("V4 narrow Run title never wraps; supported widths keep a two-row block; unknown outcome has no dangling separator", () => {
  const theme = { fg: (_: unknown, s: string) => s, bg: (_: unknown, s: string) => s, bold: (s: string) => s };
  for (const width of [8, 12, 20, 36, 80, 120]) {
    const rows = statusBlock(theme, { index: 1, label: "Waiting for permission", dot: "dim", running: 1, notes: 0, tools: 2, errors: 0 }, "▾", width);
    const title = statusParts(theme, { index: 1, label: "Waiting for permission", dot: "dim", running: 1, notes: 0, tools: 2, errors: 0 }, width).first("▾");
    assert.equal(title.length, 1, `title must not wrap even at ${width} columns`);
    if (width >= 20) assert.ok(rows.length <= 2, `${width}: ${rows.join("\n")}`);
    assert.ok(rows.every((row) => visibleWidth(row) <= width));
  }
  assert.doesNotMatch(statusBlock(theme, { index: 1, label: "", dot: "dim", running: 0, notes: 0, tools: 1, errors: 0 }, "▾", 80)[0], /Run 1 ·/);
});

test("stage B static prefixes: only a failed Run is a dim cross; existing cancellation copy stays intact", () => {
  const colours: Array<[string, string]> = [];
  const theme = { fg: (colour: string, s: string) => { colours.push([colour, s]); return s; }, bg: (_: string, s: string) => s, bold: (s: string) => s };
  for (const [metadata, label, glyph] of [
    [{ phase: "waiting_permission", live: true }, "Waiting for permission", "●"],
    [{ phase: "waiting_answer", live: true }, "Waiting for answer", "●"],
    [{ outcome: "completed" }, "Completed", "●"],
    [{ outcome: "failed" }, "Failed", "✗"],
    [{ outcome: "cancelled" }, "Cancelled", "●"],
    [{ outcome: "interrupted" }, "Interrupted", "●"],
  ] as const) {
    const run = new RunGroup({ index: 1, ...metadata }, () => theme as never, true);
    const tool = new ToolExecutionComponent("bash", "colour-test", { command: "true" }, {}, undefined, { requestRender() {} } as never, process.cwd());
    tool.setArgsComplete();
    tool.updateResult({ content: [{ type: "text", text: "ok" }], isError: false });
    run.addTool(tool);
    colours.length = 0;
    run.render(80);
    assert.ok(colours.some(([c, s]) => c === "dim" && s === glyph), `${label}: prefix is dim ${glyph}`);
    assert.ok(colours.some(([, s]) => s.includes(label)), "state always remains readable without colour");
    run.clear();
  }
  colours.length = 0;
  const result = groupFooter({}, {}, theme, { hasResult: true, stopped: true, timing: { durationMs: 8_000 } });
  assert.match(result, /Cancelled · 8s/);
  assert.ok(colours.some(([c, s]) => c === "warning" && s.includes("Cancelled")));
});
