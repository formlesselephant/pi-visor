import assert from "node:assert/strict";
import test from "node:test";
import { activitySummary, RequestLifecycle } from "../src/request-lifecycle.js";
import type { RequestSnapshot } from "../src/agy-adapter.js";

const request = (patch: Partial<RequestSnapshot> = {}): RequestSnapshot => ({ requestId: "r1", boundaryEntryId: "u1", revision: 1, outcome: "running", phase: "connecting", tools: [], ...patch });
function setup() {
  let now = 1_000;
  const lifecycle = new RequestLifecycle(() => now);
  return { lifecycle, at: (value: number) => { now = value; } };
}

test("P0 clock: submitted has no elapsed clock; first response starts once across thinking, tools, body and waits", () => {
  const { lifecycle: l, at } = setup(); l.start();
  at(30_000); assert.equal(l.snapshot!.respondedAt, undefined);
  l.response("thinking"); assert.equal(l.snapshot!.respondedAt, 30_000);
  at(40_000); l.response("executing");
  at(50_000); l.prompt("waiting_permission");
  at(60_000); l.response("writing");
  assert.equal(l.snapshot!.respondedAt, 30_000);
  l.piEnd("stop"); at(102_000); assert.equal(l.settle(false), true);
  assert.equal(activitySummary(l.snapshot!), "Completed · 1m 12s");
  const frozen = l.snapshot; at(900_000); l.response("thinking"); l.piEnd("error");
  assert.equal(l.settle(false), false); assert.deepEqual(l.snapshot, frozen);
});

test("P0 clock: intermediate toolUse/message stop never settles and a continuation replaces the candidate outcome", () => {
  const { lifecycle: l, at } = setup(); l.start(); l.response("executing");
  l.piEnd("toolUse"); at(8_000); assert.equal(l.active, true);
  l.piEnd("error"); l.piBoundary("error"); assert.equal(l.active, true);
  l.piEnd(undefined); l.response("writing"); l.piEnd("stop");
  at(11_000); l.settle(false);
  assert.equal(activitySummary(l.snapshot!), "Completed · 10s");
});

for (const [reason, aborted, label] of [["error", false, "Failed"], ["aborted", true, "Cancelled"], [undefined, false, "Ended"]] as const) {
  test(`P0 clock: no-response terminal ${label} never invents success or an elapsed duration`, () => {
    const { lifecycle: l } = setup(); l.start(); l.piEnd(reason); l.settle(aborted);
    assert.equal(activitySummary(l.snapshot!), label);
    assert.equal(l.snapshot!.respondedAt, undefined);
  });
}

test("P0 clock: actual boundary error/abort outcomes override a stale Pi stop candidate", () => {
  for (const [outcome, label] of [["error", "Failed"], ["aborted", "Cancelled"]]) {
    const { lifecycle: l } = setup(); l.start(); l.piEnd("stop"); l.piBoundary(outcome); l.settle(false);
    assert.equal(activitySummary(l.snapshot!), label);
  }
});

for (const [outcome, label] of [["error", "Failed"], ["aborted", "Cancelled"]] as const) {
  test(`P0 review: successful AGY provider cannot hide outer boundary ${outcome}`, () => {
    const { lifecycle: l } = setup(); l.start(); l.agy(request(), "u1"); l.response("writing");
    l.agy(request({ outcome: "completed", phase: "idle" }), "u1");
    l.piBoundary(outcome); l.settle(false);
    assert.equal(activitySummary(l.snapshot!), `${label} · 0s`);
  });
}

test("P0 review: a continued boundary retires provider/message/outer candidates without resetting the clock", () => {
  const { lifecycle: l, at } = setup(); l.start(); l.agy(request(), "u1"); l.response("writing");
  l.agy(request({ outcome: "failed", phase: "idle" }), "u1"); l.piEnd("error"); l.piBoundary("error");
  l.piBoundary("error", true);
  assert.equal(l.active, true); assert.equal(l.snapshot!.respondedAt, 1000);
  assert.equal(l.agy(request({ outcome: "failed", phase: "idle", revision: 9 }), "u1"), false, "late old provider enrichment stays retired");
  at(9000); l.piEnd("stop"); l.piBoundary("completed"); l.settle(false);
  assert.equal(activitySummary(l.snapshot!), "Completed · 8s");
});

test("P0 review: next assistant start clears an earlier observed boundary candidate if a later handler chose continuation", () => {
  const { lifecycle: l } = setup(); l.start(); l.agy(request(), "u1"); l.response("writing");
  l.agy(request({ outcome: "completed", phase: "idle" }), "u1"); l.piBoundary("error");
  l.piEnd(undefined); l.piEnd("stop"); l.settle(false);
  assert.equal(l.snapshot!.outcome, "completed");
});

test("P0 AGY: accepted phases do not start response timing; an observed tool does, without hiding authoritative waits",  () => {
  const { lifecycle: l, at } = setup(); l.start();
  l.agy(request(), "u1"); at(4_000); l.agy(request({ revision: 2, phase: "thinking" }), "u1");
  assert.equal(l.snapshot!.respondedAt, undefined);
  at(9_000); l.agy(request({ phase: "executing" }), "u1");
  assert.equal(l.snapshot!.respondedAt, undefined);
  l.response("executing", "content-or-tool");
  assert.equal(l.snapshot!.respondedAt, 9_000);
  assert.equal(l.snapshot!.contentRespondedAt, 9_000);
  l.agy(request({ phase: "waiting_answer" }), "u1"); l.response("writing"); l.piEnd("stop");
  assert.equal(l.snapshot!.phase, "waiting_answer");
  assert.equal(l.settle(false), false, "generic Pi terminal cannot settle a still-running AGY request");
});

for (const outcome of ["failed", "cancelled", "interrupted", "unknown"] as const) {
  test(`P0 AGY: public ${outcome} outcome wins over generic Pi success`, () => {
    const { lifecycle: l } = setup(); l.start(); l.agy(request(), "u1"); l.response("writing");
    l.piEnd("stop"); l.piBoundary("completed"); l.agy(request({ outcome, phase: "idle" }), "u1");
    assert.equal(l.active, true, "API provider terminal still waits for whole-loop settlement");
    l.settle(false); assert.equal(l.snapshot!.outcome, outcome);
    assert.doesNotMatch(activitySummary(l.snapshot!), /Completed/);
  });
}

test("P0 AGY: retired provider requests and old user boundaries cannot replace a current request", () => {
  const { lifecycle: l } = setup(); l.start(); l.agy(request(), "u1");
  l.agy(request({ outcome: "completed", phase: "idle" }), "u1");
  const r2 = request({ requestId: "r2" }); assert.equal(l.agy(r2, "u1"), true);
  assert.equal(l.agy(request({ outcome: "failed", phase: "idle" }), "u1"), false);
  assert.equal(l.snapshot!.source, "agy");
  l.start(); const next = l.snapshot;
  assert.equal(l.agy(request({ outcome: "running", phase: "writing" }), "u2"), false);
  assert.equal(l.agy(request({ requestId: "unseen-old", boundaryEntryId: "u1" }), "u2"), false);
  assert.equal(l.agy(request({ requestId: "old-terminal", boundaryEntryId: "u2", outcome: "failed" }), "u2"), false);
  assert.deepEqual(l.snapshot, next);
});

test("P0 AGY: terminal interruption is not relabelled cancellation by a generic abort flag; reset blocks all late facts", () => {
  const { lifecycle: l } = setup(); l.start(); l.agy(request(), "u1");
  l.agy(request({ outcome: "interrupted", phase: "idle" }), "u1"); l.settle(true);
  assert.equal(l.snapshot!.outcome, "interrupted");
  l.reset(); assert.equal(l.agy(request(), "u1"), false); l.response("thinking");
  assert.equal(l.settle(false), false); assert.equal(l.snapshot, undefined);
});
