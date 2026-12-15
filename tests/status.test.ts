import assert from "node:assert/strict";
import test from "node:test";
import { StatusController, statusText } from "../src/status.js";

test("flush preserves explicit now and deduplicates running writes without stopping renewal", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 9_000;
  const controller = new StatusController(() => now, 500);
  const writes: string[] = []; let clears = 0;
  const sink = { write: (text: string) => writes.push(text), clear: () => { clears++; } };
  controller.acquire("agy");
  try {
    controller.update("agy", { outcome: "running", startedAt: 1_000, now: 2_000 }, sink, true);
    t.mock.timers.tick(1_500);
    assert.deepEqual(writes, ["Working · 1s"], "explicit now is stable even across running timer renewals");
    controller.update("agy", { outcome: "running", startedAt: 1_000 }, sink, true);
    t.mock.timers.tick(500);
    assert.deepEqual(writes, ["Working · 1s", "Working · 8s"], "same running text is not republished");
    now = 10_000;
    t.mock.timers.tick(500);
    assert.equal(writes.at(-1), "Working · 9s", "timer renews even when preceding tick was deduplicated");
    controller.update("agy", { phase: "idle" }, sink, true);
    controller.update("agy", { phase: "idle" }, sink, true);
    assert.equal(clears, 1, "identical clear is not repeated");
    controller.release("agy");
    t.mock.timers.tick(1_000);
    assert.equal(writes.length, 3, "release cancels timer");
  } finally { controller.dispose(); }
});

test("status maps waiting states without parsing phaseDetail and formats elapsed time", () => {
  assert.equal(statusText({ phase: "waiting_permission", startedAt: 1_000, now: 9_000 }), "Waiting for permission · 8s");
  assert.equal(statusText({ phase: "waiting_answer", startedAt: 1_000, now: 73_000 }), "Waiting for answer · 1m 12s");
  assert.equal(statusText({ phase: "thinking", outcome: "failed" }), "Failed");
  assert.equal(statusText({ phase: "idle" }), undefined);
  assert.equal(statusText({ phase: "connecting", waiting: true }), "Waiting");
  assert.equal(statusText({ phase: "waiting_answer", waiting: true }), "Waiting for answer");
  assert.equal(statusText({ startedAt: 0, now: 2000 }), "Working · 2s");
});

test("AGY status is gated by explicit acquisition and release never writes to the released sink", async () => {
  const status = new StatusController(Date.now, 5);
  const writes: string[] = []; let clears = 0;
  const sink = { write: (v: string) => writes.push(v), clear: () => { clears++; } };
  assert.equal(status.update("agy", { phase: "thinking" }, sink), false);
  status.acquire("agy");
  status.update("agy", { phase: "thinking" }, sink, true);
  assert.deepEqual(writes, ["Working"]);
  status.release("agy");
  assert.equal(status.update("pi", { phase: "thinking" }, sink), false, "release does not transfer AGY status ownership to a Visor writer");
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(writes, ["Working"]);
  assert.equal(clears, 0);
  status.dispose();
});

test("Pi turn ticks cannot steal an actual active AGY Working lease", () => {
  const status = new StatusController(); const writes: string[] = [];
  const sink = { write: (v: string) => writes.push(v), clear() {} };
  status.acquire("agy"); status.acquire("pi");
  assert.equal(status.update("pi", { phase: "thinking" }, sink, true), false);
  assert.equal(status.update("agy", { phase: "executing" }, sink, true), true);
  assert.deepEqual(writes, ["Working"]);
  status.release("agy");
  assert.equal(status.update("pi", { phase: "thinking" }, sink), false, "release relinquishes ownership instead of transferring it");
  status.dispose();
});

test("P0: an explicitly idle Native display claim cannot deny ordinary Pi its Working writer", () => {
  const status = new StatusController(); const writes: string[] = [];
  const sink = { write: (text: string) => writes.push(text), clear() {} };
  try {
    status.acquire("agy"); status.update("agy", { phase: "idle" }, sink, true);
    status.acquire("pi");
    assert.equal(status.update("pi", { phase: "connecting", waiting: true }, sink, true), true);
    assert.equal(status.update("pi", { phase: "writing", startedAt: 1000, now: 3000 }, sink, true), true);
    assert.deepEqual(writes, ["Waiting", "Working · 2s"]);
    assert.equal(status.update("agy", { phase: "thinking" }, sink, true), false, "idle display presence alone does not reacquire active ownership");
  } finally { status.dispose(); }
});

test("status updates are throttled and duplicate text is suppressed", async () => {
  const status = new StatusController(Date.now, 5);
  const writes: string[] = [];
  const sink = { write: (v: string) => writes.push(v), clear() {} };
  status.acquire("pi");
  status.update("pi", { phase: "thinking" }, sink);
  status.update("pi", { phase: "executing" }, sink);
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.deepEqual(writes, ["Working"]);
  status.dispose();
});
