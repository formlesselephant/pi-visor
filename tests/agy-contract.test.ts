/** Consumer contract only: read producer JSON, never import producer implementation here.
 * The fixture's expectedHistory is the decoder oracle; the actual API decoder is checked in joint-integration.
 */
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import test from "node:test";
import { AgyAdapter, decodeHistory, mergeRequests, validRequest } from "../src/agy-adapter.js";
import type { AgyHost, HistoryEnvelope, HistoryResult, LiveSnapshot, NativeUiApi, RequestEvent, RequestSnapshot } from "../src/agy-adapter.js";

const directory = new URL("../../pi-agy-native/tests/fixtures/ui-api-v2/", import.meta.url);
const names = ["late-update", "legacy-history", "parallel-error", "success", "truncated-output", "waiting-cancel"];
assert.deepEqual((await readdir(directory)).filter((f) => f.endsWith(".json")).sort(), names.map((n) => `${n}.json`));
interface Fixture {
  fixtureVersion: number; name: string; initial: LiveSnapshot; events: RequestEvent[];
  history: HistoryEnvelope[]; expectedRequests: RequestSnapshot[]; expectedHistory: HistoryResult[];
}

for (const name of names) {
  test(`shared AGY fixture ${name}: initial → events → history matches the complete v2 contract`, async () => {
    const fixture: Fixture = JSON.parse(await readFile(new URL(`${name}.json`, directory), "utf8"));
    assert.equal(fixture.fixtureVersion, 2);
    const original = JSON.stringify(fixture);
    let listener!: (event: RequestEvent) => void;
    let history: HistoryEnvelope[] = [];
    let closed = 0;
    let claimed = 0;
    const applied = new Map<string, RequestSnapshot>();
    const observed: RequestSnapshot[] = [];
    const api: NativeUiApi = {
      apiVersion: 2, generation: fixture.initial.generation,
      connect(options) {
        assert.equal(options.sessionKey, fixture.initial.sessionKey);
        listener = options.onRequest;
        return { snapshot: fixture.initial, claim: () => { claimed++; return true; }, close: () => { closed++; } };
      },
      decodeHistory(entry) {
        const index = fixture.history.findIndex((item) => item.id === entry.id);
        assert.ok(index >= 0, "decoder must receive the original fixture envelope");
        assert.deepEqual(entry, fixture.history[index]);
        return fixture.expectedHistory[index];
      },
    };
    const host: AgyHost = {
      sessionKey: () => fixture.initial.sessionKey, history: () => history,
      prepare: () => true, commit: () => true, rollback: () => { applied.clear(); },
      update(request) { applied.set(request.requestId, request); observed.push(request); },
      onLegacy(enabled) { assert.equal(enabled, false, "v2 discovery must not enable legacy events"); },
      warn(message) { assert.fail(message); },
    };
    const adapter = new AgyAdapter({ on: () => () => {}, emit: (_channel, payload) => (payload as { accept(api: NativeUiApi): void }).accept(api) }, host);
    try {
      adapter.start();
      assert.deepEqual([...applied.values()], fixture.initial.requests);
      for (const event of fixture.events) {
        assert.ok(validRequest(event.request));
        listener(event);
        const length = observed.length;
        listener(event); // The same producer event is idempotent.
        assert.equal(observed.length, length);
      }
      assert.deepEqual([...applied.values()].sort((a, b) => a.requestId.localeCompare(b.requestId)), fixture.expectedRequests);
      const length = observed.length;
      for (const event of [...fixture.events].reverse()) listener(event);
      assert.equal(observed.length, length, "late/out-of-order events cannot rewind the watermark");
      assert.deepEqual(mergeRequests(fixture.initial.requests, fixture.events.map((event) => event.request)), fixture.expectedRequests);

      history = fixture.history;
      const decoded = decodeHistory(api, history);
      assert.deepEqual(decoded.unsupported, []);
      assert.deepEqual(decoded.supported.map(({ request, legacy }) => ({ kind: "supported", request, legacy })), fixture.expectedHistory);
      adapter.refresh();
      const expectedHistory = fixture.expectedHistory.flatMap((result) => result.kind === "supported" ? [result.request] : []);
      assert.deepEqual([...applied.values()].sort((a, b) => a.requestId.localeCompare(b.requestId)), mergeRequests(fixture.initial.requests, expectedHistory));
      assert.equal(claimed, 2);
      assert.equal(closed, 1);
      assert.equal(JSON.stringify(fixture), original, "read-only fixture objects must not be mutated");
    } finally { adapter.stop(); }
    assert.equal(closed, 2);
  });
}
