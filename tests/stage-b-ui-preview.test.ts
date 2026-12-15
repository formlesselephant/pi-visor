import assert from "node:assert/strict";
import test from "node:test";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { renderStageBPreview } from "../tools/preview-stage-b-ui.js";

for (const themeName of ["dark", "light"] as const) for (const width of [80, 120] as const) {
  test(`stage B production Run preview: ${themeName}, ${width} columns, static prefixes and original alignment`, () => {
    const { working, completed, roleCalls, theme } = renderStageBPreview(themeName, width);
    const find = (rows: string[], text: string) => rows.find((row) => stripTerminalSequences(row).includes(text))!;
    assert.ok(working[0].includes(theme.fg("text", "●")));
    assert.ok(completed[0].includes(theme.fg("dim", "●")));
    assert.match(stripTerminalSequences(completed[0]).trimEnd(), /^▾ ● Run 1 · Completed$/);
    for (const rows of [working, completed]) {
      assert.equal(visibleWidth(rows[0]), width, "header keeps native mouse-area width");
      assert.ok(!stripTerminalSequences(rows[0]).includes("10:04:12"));
      assert.ok(rows[1].includes(theme.fg("error", "1 error")));
      assert.ok(find(rows, "Bash(printf success)").includes(theme.fg("dim", "●")));
      assert.ok(find(rows, "Bash(exit 2)").includes(theme.fg("dim", "✗")));
      const commentary = rows.filter((row) => stripTerminalSequences(row).includes("Commentary"));
      assert.equal(commentary.length, 1);
      assert.match(stripTerminalSequences(commentary[0]), /^│ ● Commentary Check the result before continuing\./);
      assert.ok(commentary[0].startsWith(theme.fg("borderMuted", "│") + " " + theme.fg("dim", "●")), "Commentary has a dim dot in either Run state");
      assert.ok(find(rows, "exit 2 ·").includes(theme.fg("error", "  ✗ exit 2")));
      assert.equal(rows.filter((row) => stripTerminalSequences(row).includes("✗ exit 2 ·")).length, 1);
      assert.ok(rows.slice(1, -1).every((row) => row.startsWith(theme.fg("borderMuted", "│"))));
      assert.match(stripTerminalSequences(rows.at(-1)!), /^▴ Collapse · Run 1/);
      assert.doesNotMatch(rows.map(stripTerminalSequences).join("\n"), /○|▶|\bRunning\b/);
    }
    assert.ok(find(working, "Bash(sleep 12)").includes(theme.fg("text", "●")));
    assert.ok(find(completed, "Bash(sleep 12)").includes(theme.fg("dim", "●")));
    assert.ok(roleCalls.some(([role, text]) => role === "muted" && text === "6s"));
    assert.ok(roleCalls.some(([role, text]) => role === "text" && stripTerminalSequences(text).startsWith("Run 1")));
  });
}
