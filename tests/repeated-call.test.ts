import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { before, test } from "node:test";
import * as Pi from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { RunGroup } from "../src/run-group.js";
import { patchToolExecutionComponent } from "../src/tool-display.js";
const tm = await import(new URL("./modes/interactive/theme/theme.js", import.meta.resolve("@earendil-works/pi-coding-agent")).href);
Pi.initTheme("dark");
const ui = { requestRender() {} } as never;
before(() => { assert.ok(patchToolExecutionComponent()); assert.equal(tm.theme.name, "dark"); });
function title(component: Pi.ToolExecutionComponent) {
  return component.render(80).find((line) => /^(Bash\(|read |edit |● )/.test(stripTerminalSequences(line).trim()))!;
}
for (const pending of [false, true]) {
  test(`grouped generic call uses ● Name(args) without duplicate expanded header; flat stays untouched (${pending ? "pending" : "settled"})`, () => {
    const c = new Pi.ToolExecutionComponent("bash", "repeat", { command: "printf fixture" }, {}, undefined, ui, process.cwd());
    if (!pending) c.updateResult({ content: [{ type: "text", text: "fixture body" }], isError: false });
    const first = title(c);
    const g = new RunGroup({ index: 1 }, () => tm.theme, true);
    const view = g.addTool(c, { timing: {} }); view.setExpanded(true);
    const lines = view.render(80);
    const stripped = lines.map((l) => stripTerminalSequences(l).trim());
    assert.equal(stripped.filter((l) => l.includes("Bash(printf fixture)")).length, 1, "single clean call header");
    assert.ok(lines[0].includes(tm.theme.getFgAnsi("muted")), "muted parentheses/args");
    assert.ok(stripped[1].startsWith(pending ? "pending" : "1 line"));
    if (!pending) assert.ok(stripped.some((l) => l.includes("fixture body")));
    view.setExpanded(false); g.removeChild(c);
    assert.equal(title(c), first, "flat styling unchanged after detach");
  });
}

test("native read/edit grouped calls use PascalCase(args) while keeping native diff/body colors", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "visor-repeat-"));
  try {
    await writeFile(join(cwd, "fixture.txt"), "before\nend\n");
    const editArgs = { path: "fixture.txt", edits: [{ oldText: "before", newText: "after" }] };
    const definition = Pi.createEditToolDefinition(cwd);
    const edit = new Pi.ToolExecutionComponent("edit", "edit-repeat", editArgs, {}, definition, ui, cwd);
    edit.setArgsComplete();
    const result = await definition.execute("edit-repeat", editArgs, undefined, undefined, { cwd } as never);
    edit.updateResult({ ...result, isError: false });
    const first = title(edit);
    const g = new RunGroup({ index: 1 }, () => tm.theme, true);
    const view = g.addTool(edit, { timing: {} }); view.setExpanded(true);
    const lines = view.render(80);
    assert.equal(stripTerminalSequences(lines[0]).trim(), "● Edit(fixture.txt)");
    assert.equal(lines.map((l) => stripTerminalSequences(l).trim()).filter((l) => l.includes("Edit(fixture.txt)")).length, 1);
    assert.equal(stripTerminalSequences(lines[1]).trim(), "Applied edit");
    const added = lines.find((line) => /\+1 after/.test(stripTerminalSequences(line)))!;
    const removed = lines.find((line) => /-1 before/.test(stripTerminalSequences(line)))!;
    assert.ok(added.includes(tm.theme.getFgAnsi("toolDiffAdded")), "native additions retain diff color");
    assert.ok(removed.includes(tm.theme.getFgAnsi("toolDiffRemoved")), "native removals retain diff color");
    g.removeChild(edit);
    assert.equal(title(edit), first, "flat native edit restored on detach");

    const read = new Pi.ToolExecutionComponent("read", "read-repeat", { path: "fixture.txt" }, {}, Pi.createReadToolDefinition(cwd), ui, cwd);
    read.updateResult({ content: [{ type: "text", text: "native read body" }], isError: false });
    const readFirst = title(read);
    const readView = g.addTool(read, { timing: {} }); readView.setExpanded(true);
    const readLines = readView.render(80);
    assert.equal(stripTerminalSequences(readLines[0]).trim(), "● Read(fixture.txt)");
    assert.equal(stripTerminalSequences(readLines[1]).trim(), "Read 1 line");
    assert.ok(readLines.some((line) => stripTerminalSequences(line).includes("native read body") && line.includes(tm.theme.getFgAnsi("toolOutput"))));
    g.removeChild(read);
    assert.equal(title(read), readFirst, "flat native read restored on detach");
  } finally { await rm(cwd, { recursive: true, force: true }); }
});
