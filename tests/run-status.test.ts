import assert from "node:assert/strict";
import { test } from "node:test";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { statusBlock, statusParts, type RunStatus } from "../src/run-status.js";
import type { RunTheme } from "../src/run-style.js";

const plain: RunTheme = { fg: (_c: string, t: string) => t, bg: (_c: string, t: string) => t, bold: (t: string) => t } as unknown as RunTheme;
const base: RunStatus = {
  index: 2, label: "Completed", dot: "dim", durationMs: 72000, tools: 5, running: 0, notes: 0, errors: 1,
  tasks: { done: 3, total: 8 },
};
const header = (status: RunStatus, width: number, arrow = "▸") =>
  stripTerminalSequences(statusBlock(plain, status, arrow, width)[0]).trim();

test("compact one-row header renders tools, running, duration, errors and tasks cleanly", () => {
  assert.equal(header(base, 120), "▸ ● 5 tools · 1m 12s · 1 error · tasks 3/8");
  assert.equal(header({ ...base, label: "Working", dot: "text", running: 2, errors: 0, tasks: undefined }, 120, "▾"), "▾ ● 5 tools · 2 running · 1m 12s");
  assert.equal(header({ ...base, tools: 1, errors: 0, tasks: undefined, durationMs: 420 }, 120), "▸ ● 1 tool · 420ms");
  assert.equal(header({ ...base, label: "Failed", errors: 1, tasks: undefined }, 120), "▸ ✗ 5 tools · Failed · 1m 12s · 1 error");
  assert.equal(header({ ...base, label: "Cancelled", errors: 0, tasks: undefined }, 120), "▸ ● 5 tools · Cancelled · 1m 12s");
  assert.equal(statusParts(plain, base, 80).rest.length, 0);
});

test("narrow widths drop tasks, then duration, then running while keeping tools and errors", () => {
  const status: RunStatus = { ...base, label: "Working", dot: "text", running: 2 };
  const noTasks = header(status, 38);
  assert.doesNotMatch(noTasks, /tasks/);
  assert.match(noTasks, /5 tools/);
  assert.match(noTasks, /1 error/);
  const tight = header(status, 24);
  assert.match(tight, /5 tools/);
  assert.match(tight, /1 error/);
});

test("no-usage and no-task completed group shows only tool count when duration is unknown", () => {
  assert.equal(header({ ...base, tasks: undefined, errors: 0, durationMs: undefined }, 120), "▸ ● 5 tools");
});
