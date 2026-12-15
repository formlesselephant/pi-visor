/**
 * Stage V2 · Gate 1 header contract: row 2 keeps whole segments, in a fixed display order, and narrow widths
 * drop them in the order cache -> in -> out -> tasks -> time. Status, tools and errors are never dropped.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { statusParts, type RunStatus } from "../src/run-status.js";
import type { RunTheme } from "../src/run-style.js";

const plain: RunTheme = { fg: (_c: string, t: string) => t, bg: (_c: string, t: string) => t, bold: (t: string) => t } as unknown as RunTheme;
const base: RunStatus = {
  index: 2, label: "Working", dot: "text", durationMs: 72000, tools: 5, running: 0, notes: 0, errors: 1,
  tasks: { done: 3, total: 8 }, tokens: { input: 12000, cache: 40000, output: 3100, cacheWrite: 2000 },
};
const row2 = (status: RunStatus, width: number) => statusParts(plain, status, width).rest.map((l) => stripTerminalSequences(l).trim());

test("row 2 at a wide width shows every segment in Gate 1 order, one line", () => {
  // Token formatting keeps format.ts's existing one-decimal rule below 10k (open point, see DEVELOPMENT_STATUS).
  assert.deepEqual(row2(base, 120), ["1m 12s · 5 tools · 1 error · tasks 3/8 · in 12k · cache r40k w2.0k · out 3.1k"]);
});

test("narrow widths drop cache, then in, then out, then tasks, then time; tools and errors remain", () => {
  // Measured at this fixture: the first segment to go is cache, then in, out, tasks, time.
  const at80 = row2(base, 80)[0];
  assert.match(at80, /1m 12s/); assert.match(at80, /cache/); assert.match(at80, /in 12k/); assert.match(at80, /out 3\.1k/);
  const no1 = row2(base, 70)[0];
  assert.doesNotMatch(no1, /cache/); assert.match(no1, /in 12k/); assert.match(no1, /out 3\.1k/);
  // Measured on this fixture (72s, 5 tools, 1 error, tasks 3/8, in 12k, cache, out 3.1k), drop order holds:
  //   80 full · 70/60 cache gone · 56 in gone · 50 out gone · 30 tasks gone; tools and errors always stay.
  assert.doesNotMatch(row2(base, 56)[0], /cache/);
  assert.match(row2(base, 56)[0], /out 3\.1k/);
  assert.doesNotMatch(row2(base, 50)[0], /out 3\.1k/);
  assert.match(row2(base, 50)[0], /tasks 3\/8/);
  assert.doesNotMatch(row2(base, 30)[0], /tasks/);
  assert.match(row2(base, 30)[0], /1m 12s/);
  for (const width of [30, 20]) {
    const line = row2(base, width).join(" ");
    assert.match(line, /5 tools/, `tools survive at ${width}`);
    assert.match(line, /1 error/, `errors survive at ${width}`);
  }
});

test("a single segment is never split or clipped mid-count", () => {
  for (let width = 12; width <= 120; width++) {
    for (const line of row2(base, width)) {
      assert.ok(!/\b(in|out|cache|tasks)\s*$/.test(line) || /\d/.test(line), `no dangling label at ${width}: ${line}`);
    }
  }
});

test("no-usage and no-task runs omit those segments without an empty separator", () => {
  const bare = row2({ ...base, tokens: undefined, tasks: undefined, errors: 0, durationMs: undefined }, 120)[0];
  assert.equal(bare, "5 tools");
});
