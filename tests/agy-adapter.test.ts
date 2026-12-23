import assert from "node:assert/strict";
import test from "node:test";
import { AgyAdapter, decodeHistory, mergeRequests, validRequest, type AgyEventBus, type AgyHost, type NativeUiApi, type RequestEvent, type RequestSnapshot } from "../src/agy-adapter.js";

const request = (requestId: string, revision: number, phase: RequestSnapshot["phase"] = "thinking"): RequestSnapshot => ({
  requestId, boundaryEntryId: "user-1", revision, outcome: "running", phase, tools: [],
});

test("AGY request validation rejects malformed tool facts and accepts canonical v2 snapshots", () => {
  const valid = request("req-1", 1);
  assert.equal(validRequest(valid), true);
  assert.equal(validRequest({ ...valid, tools: [{ toolCallId: "t", order: 0, segment: 0, afterContentIndex: -1, toolName: "bash", args: {}, status: "pending" }] }), true);
  assert.equal(validRequest({ ...valid, tools: [{ toolCallId: "t", order: -1, segment: 0, afterContentIndex: -1, toolName: "bash", args: {}, status: "pending" }] }), false);
  assert.equal(validRequest({ ...valid, tools: [{ toolCallId: "t", order: 0, segment: -1, afterContentIndex: -1, toolName: "bash", args: {}, status: "pending" }] }), false);
  assert.equal(validRequest({ ...valid, tools: [{ toolCallId: "t", order: 0, segment: 0, afterContentIndex: -2, toolName: "bash", args: {}, status: "pending" }] }), false);
  assert.equal(validRequest({ ...valid, tools: [{ toolCallId: "t", order: 0, toolName: "bash", args: {}, status: "pending" }] }), false);
  assert.equal(validRequest({ ...valid, phase: "unknown" }), false);
});

test("AGY history delegates to ui-discover API decoder and separates unsupported entries", () => {
  const api: NativeUiApi = {
    apiVersion: 2, generation: "gen-1",
    connect: () => undefined,
    decodeHistory: (entry) => entry.id === "ok"
      ? { kind: "supported", request: request("req-1", 2), legacy: false }
      : { kind: "unsupported", reason: "version" },
  };
  const result = decodeHistory(api, [
    { id: "ok", customType: "pi-agy-native-tools", data: {} },
    { id: "old", customType: "pi-agy-native-tools", data: {} },
  ]);
  assert.deepEqual(result.supported.map((entry) => entry.request.requestId), ["req-1"]);
  assert.deepEqual(result.unsupported.map((entry) => entry.reason), ["version"]);
});

test("AGY request merge selects higher revision and treats equal revisions as idempotent", () => {
  const old = request("req-1", 2, "thinking");
  const equal = request("req-1", 2, "writing");
  const newer = request("req-1", 3, "executing");
  assert.deepEqual(mergeRequests([old], [equal], [newer], [request("req-2", 1)]), [newer, request("req-2", 1)]);
});

class MockBus implements AgyEventBus {
  listeners = new Map<string, (payload: unknown) => void>();
  api?: NativeUiApi;
  on(channel: string, listener: (payload: unknown) => void) { this.listeners.set(channel, listener); return () => this.listeners.delete(channel); }
  emit(channel: string, payload: unknown) {
    if (channel === "pi-agy-native:ui-discover:v2" && this.api) (payload as { accept(api: NativeUiApi): void }).accept(this.api);
  }
  ready(payload: unknown) { this.listeners.get("pi-agy-native:ui-ready:v2")?.(payload); }
}
function mockHost() {
  const state = { prepared: 0, committed: 0, rolledBack: 0, legacy: [] as boolean[], warnings: [] as string[], updates: [] as RequestSnapshot[] };
  const host: AgyHost = {
    sessionKey: () => "sess-1", history: () => [],
    prepare: () => { state.prepared++; return true; }, commit: () => { state.committed++; return true; },
    rollback: () => { state.rolledBack++; }, update: (r) => { state.updates.push(r); },
    onLegacy: (v) => { state.legacy.push(v); }, warn: (m) => { state.warnings.push(m); },
  };
  return { host, state };
}
function snapshot(requests: RequestSnapshot[] = []) {
  return { apiVersion: 2 as const, generation: "gen-1", sessionKey: "sess-1", scopeKey: "scope-1", sequence: 4, requests };
}

test("AGY discovery subscribes before synchronous discover and commits only after claim", () => {
  const bus = new MockBus(); const { host, state } = mockHost();
  let callback: ((event: RequestEvent) => void) | undefined;
  let claimed = 0; let closed = 0;
  bus.api = { apiVersion: 2, generation: "gen-1", decodeHistory: () => ({ kind: "unsupported", reason: "type" }),
    connect: ({ onRequest }) => { callback = onRequest; return { snapshot: snapshot([request("req-1", 1)]), claim: () => { claimed++; return true; }, close: () => { closed++; } }; } };
  const adapter = new AgyAdapter(bus, host);
  adapter.start();
  assert.equal(state.prepared, 1); assert.equal(state.committed, 1); assert.equal(claimed, 1);
  assert.equal(state.updates[0].requestId, "req-1");
  callback?.({ apiVersion: 2, generation: "gen-1", sessionKey: "sess-1", scopeKey: "scope-1", sequence: 5, request: request("req-1", 2, "writing") });
  callback?.({ apiVersion: 2, generation: "gen-1", sessionKey: "sess-1", scopeKey: "scope-1", sequence: 6, request: request("req-1", 2, "executing") });
  assert.equal(state.updates.length, 2, "equal revision and later event is idempotently ignored");
  adapter.stop();
  assert.equal(state.rolledBack, 1); assert.equal(closed, 1);
});

for (const outcome of ["completed", "failed", "cancelled", "interrupted"] as const) {
  test(`AGY ${outcome} request rejects higher-revision running events but accepts terminal enrichment`, () => {
    const bus = new MockBus(); const { host, state } = mockHost();
    let send!: (event: RequestEvent) => void;
    bus.api = { apiVersion: 2, generation: "gen-1", decodeHistory: () => ({ kind: "unsupported", reason: "type" }),
      connect: ({ onRequest }) => { send = onRequest; return { snapshot: snapshot([request("req-1", 1)]), claim: () => true, close() {} }; } };
    const adapter = new AgyAdapter(bus, host);
    try {
      adapter.start();
      const event = (revision: number, nextOutcome: RequestSnapshot["outcome"]): RequestEvent => ({
        ...snapshot(), sequence: revision + 4, request: { ...request("req-1", revision), outcome: nextOutcome },
      });
      send(event(2, outcome));
      send(event(3, "running"));
      assert.deepEqual(state.updates.map((r) => r.outcome), ["running", outcome]);
      send(event(4, outcome));
      assert.equal(state.updates.at(-1)?.revision, 4, "terminal output/time enrichment is still accepted");
    } finally { adapter.stop(); }
  });
}

test("AGY claim failure atomically rolls back mounts and closes the connection", () => {
  const bus = new MockBus(); const { host, state } = mockHost(); let closed = 0;
  bus.api = { apiVersion: 2, generation: "gen-1", decodeHistory: () => ({ kind: "unsupported", reason: "type" }),
    connect: () => ({ snapshot: snapshot([request("req-1", 1)]), claim: () => false, close: () => { closed++; } }) };
  new AgyAdapter(bus, host).start();
  assert.equal(state.prepared, 1); assert.equal(state.committed, 0);
  assert.equal(state.rolledBack, 1); assert.equal(closed, 1);
  assert.equal(state.updates.length, 0);
});

test("AGY host mount failure rolls back before commit, closes the connection, and restores base visibility", () => {
  const bus = new MockBus(); const { host, state } = mockHost(); let closed = 0;
  host.prepare = () => { state.prepared++; return false; };
  bus.api = { apiVersion: 2, generation: "gen-1", decodeHistory: () => ({ kind: "unsupported", reason: "type" }),
    connect: () => ({ snapshot: snapshot([request("req-1", 1)]), claim: () => { throw new Error("claim must not run"); }, close: () => { closed++; } }) };
  new AgyAdapter(bus, host).start();
  assert.equal(state.prepared, 1); assert.equal(state.committed, 0); assert.equal(state.rolledBack, 1); assert.equal(closed, 1);
});

test("AGY can discover a provider loaded later from ready and rejects stale-scope updates", () => {
  const bus = new MockBus(); const { host, state } = mockHost(); let callback: ((event: RequestEvent) => void) | undefined;
  const adapter = new AgyAdapter(bus, host);
  adapter.start();
  assert.equal(state.legacy.at(-1), true, "old provider fallback while v2 is absent");
  bus.api = { apiVersion: 2, generation: "gen-1", decodeHistory: () => ({ kind: "unsupported", reason: "type" }),
    connect: ({ onRequest }) => { callback = onRequest; return { snapshot: snapshot([request("req-1", 1)]), claim: () => true, close() {} }; } };
  bus.ready({ apiVersion: 2, generation: "gen-1", sessionKey: "sess-1", scopeKey: "scope-1" });
  assert.equal(state.committed, 1);
  callback?.({ apiVersion: 2, generation: "gen-1", sessionKey: "sess-1", scopeKey: "old-scope", sequence: 5, request: request("req-1", 2) });
  assert.equal(state.updates.length, 1, "stale scope does not update the mounted model");
  adapter.stop();
});

test("AGY repeated ready is idempotent; new scope closes and reconnects before consuming updates", () => {
  const bus = new MockBus(); const { host, state } = mockHost(); let scope = "scope-1"; let connects = 0; let closes = 0;
  bus.api = { apiVersion: 2, generation: "gen-1", decodeHistory: () => ({ kind: "unsupported", reason: "type" }),
    connect: () => { connects++; return { snapshot: { ...snapshot(), scopeKey: scope }, claim: () => true, close: () => { closes++; } }; } };
  const adapter = new AgyAdapter(bus, host); adapter.start();
  bus.ready({ apiVersion: 2, generation: "gen-1", sessionKey: "sess-1", scopeKey: "scope-1" });
  assert.equal(connects, 1, "same ready does not reconnect the active claim");
  scope = "scope-2";
  bus.ready({ apiVersion: 2, generation: "gen-1", sessionKey: "sess-1", scopeKey: "scope-2" });
  assert.equal(connects, 2); assert.equal(closes, 1); assert.equal(state.rolledBack, 1);
  adapter.stop();
  assert.equal(closes, 2);
});

test("AGY onClose rolls back its mounted requests and stops accepting v2 callbacks", () => {
  const bus = new MockBus(); const { host, state } = mockHost(); let callback: ((event: RequestEvent) => void) | undefined; let closeCallback: ((reason: "provider_reload") => void) | undefined;
  bus.api = { apiVersion: 2, generation: "gen-1", decodeHistory: () => ({ kind: "unsupported", reason: "type" }),
    connect: ({ onRequest, onClose }) => { callback = onRequest; closeCallback = onClose; return { snapshot: snapshot([request("req-1", 1)]), claim: () => true, close() {} }; } };
  const adapter = new AgyAdapter(bus, host); adapter.start();
  assert.equal(state.committed, 1);
  closeCallback?.("provider_reload");
  callback?.({ apiVersion: 2, generation: "gen-1", sessionKey: "sess-1", scopeKey: "scope-1", sequence: 5, request: request("req-1", 2) });
  assert.equal(state.rolledBack, 1);
  assert.equal(state.updates.length, 1, "post-close updates are ignored");
  adapter.stop();
});

test("AGY connect undefined leaves Native fallback in place and does not consume v2 updates", () => {
  const bus = new MockBus(); const { host, state } = mockHost();
  bus.api = { apiVersion: 2, generation: "gen-1", decodeHistory: () => ({ kind: "unsupported", reason: "type" }), connect: () => undefined };
  new AgyAdapter(bus, host).start();
  assert.equal(state.prepared, 0); assert.equal(state.committed, 0); assert.equal(state.rolledBack, 1);
  assert.equal(state.legacy.at(-1), false, "known v2 service never mixes the legacy event channel");
});
