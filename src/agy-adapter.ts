/**
 * Stage V3 · AGY Native UI API v2 consumer.
 *
 * Contract types are structural and intentionally local: production code does not import the producer package.
 * API discovery/connection ownership is added below this pure normalization layer.
 */
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type ToolStatus = "pending" | "in_progress" | "completed" | "failed" | "cancelled" | "interrupted";
export type RequestOutcome = "running" | "completed" | "failed" | "cancelled" | "interrupted" | "unknown";
export type Phase = "connecting" | "thinking" | "executing" | "writing" | "waiting_permission" | "waiting_answer" | "cancelling" | "idle";
export type CloseReason = "released" | "scope_changed" | "provider_reload" | "consumer_error" | "superseded";

export interface ToolSnapshot {
  toolCallId: string; order: number; segment: number; afterContentIndex: number;
  toolName: string; rawName?: string;
  args: { [key: string]: Json }; status: ToolStatus; outputText?: string;
  outputTruncated?: boolean; exitCode?: number; observedStartAt?: number;
  endedAt?: number; durationMs?: number; argsSummary?: string;
}
export interface RequestSnapshot {
  requestId: string; boundaryEntryId: string | null; revision: number;
  outcome: RequestOutcome; phase: Phase; phaseDetail?: string; startedAt?: number;
  endedAt?: number; tools: readonly ToolSnapshot[];
}
export interface LiveSnapshot {
  apiVersion: 2; generation: string; sessionKey: string; scopeKey: string;
  sequence: number; requests: readonly RequestSnapshot[];
}
export interface RequestEvent {
  apiVersion: 2; generation: string; sessionKey: string; scopeKey: string;
  sequence: number; request: RequestSnapshot;
}
export interface HistoryEnvelope { id: string; customType: string; data: unknown }
export type HistoryResult =
  | { kind: "supported"; request: RequestSnapshot; legacy: boolean }
  | { kind: "unsupported"; reason: "version" | "malformed" | "type" };
export interface PresentationConnection { snapshot: LiveSnapshot; claim(): boolean; close(): void }
export interface NativeUiApi {
  apiVersion: 2; generation: string;
  connect(options: { sessionKey: string; onRequest(event: RequestEvent): void; onClose(reason: CloseReason): void }): PresentationConnection | undefined;
  decodeHistory(entry: HistoryEnvelope): HistoryResult;
}
export interface ReadyNotice { apiVersion: number; generation: string; sessionKey: string; scopeKey: string }
export interface DiscoverRequest { apiVersion: 2; accept(api: NativeUiApi): void }

export interface DecodedEntry { entry: HistoryEnvelope; request: RequestSnapshot; legacy: boolean }

export interface AgyEventBus {
  on(channel: string, listener: (payload: unknown) => void): (() => void) | { unsubscribe(): void };
  emit(channel: string, payload: unknown): void;
}
export interface AgyHost {
  sessionKey(): string | undefined;
  history(): readonly HistoryEnvelope[];
  /** Prepare all candidate Run mounts without suppressing Native's base renderers. */
  prepare(requests: readonly RequestSnapshot[], entries: readonly DecodedEntry[]): boolean;
  /** Suppress only supported base entries after claim succeeds. False requests atomic rollback. */
  commit(entries: readonly DecodedEntry[]): boolean;
  rollback(): void;
  update(request: RequestSnapshot, statusEligible?: boolean): void;
  onLegacy(enabled: boolean): void;
  warn(message: string): void;
}

const READY = "pi-agy-native:ui-ready:v2";
const DISCOVER = "pi-agy-native:ui-discover:v2";
const asUnsubscribe = (value: (() => void) | { unsubscribe(): void }): (() => void) =>
  typeof value === "function" ? value : () => value.unsubscribe();
const validReady = (v: unknown): v is ReadyNotice => isObj(v) && v.apiVersion === 2 &&
  typeof v.generation === "string" && typeof v.sessionKey === "string" && typeof v.scopeKey === "string";

/** Synchronous discovery and atomic ownership adapter. No run is committed or base row hidden before claim succeeds. */
export class AgyAdapter {
  private offReady?: () => void;
  private api?: NativeUiApi;
  private connection?: PresentationConnection;
  private context?: ReadyNotice;
  private sequence = -1;
  private revisions = new Map<string, number>();
  private terminalRequests = new Set<string>();
  private active = false;
  private busy = false;
  private pending: RequestEvent[] = [];
  private stopped = false;
  private warnedVersion = false;
  constructor(private readonly bus: AgyEventBus, private readonly host: AgyHost) {}

  start(): void {
    if (this.offReady || this.stopped) return;
    // Ready listener must exist before discover because the producer accepts synchronously inside emit().
    this.offReady = asUnsubscribe(this.bus.on(READY, (raw) => this.ready(raw)));
    this.discover();
  }

  /** Release presentation before the host clears/rebuilds its native transcript; refresh after the rebuild. */
  suspend(): void {
    if (!this.stopped) this.release("scope_changed", true);
  }

  /** Re-read the current session/history and rediscover after host session/tree/compaction boundaries. */
  refresh(): void {
    if (this.stopped) return;
    this.release("scope_changed", true);
    this.discover();
  }

  private discover(connectImmediately = true): void {
    if (this.stopped) return;
    this.api = undefined;
    let accepted: NativeUiApi | undefined;
    try {
      this.bus.emit(DISCOVER, { apiVersion: 2, accept: (api: NativeUiApi) => { accepted = api; } });
    } catch { /* no compatible service */ }
    if (!accepted) {
      this.host.onLegacy(true);
      return;
    }
    this.host.onLegacy(false);
    this.api = accepted;
    if (accepted.apiVersion !== 2) { this.api = undefined; return; }
    // Visor may load after Native already emitted ready. connect() snapshot supplies the current scope.
    if (connectImmediately && !this.active && !this.busy) {
      const sessionKey = this.host.sessionKey();
      if (sessionKey) this.connect(accepted, { apiVersion: 2, generation: accepted.generation, sessionKey, scopeKey: "" }, sessionKey);
    }
  }

  private ready(raw: unknown): void {
    if (this.stopped || !validReady(raw)) return;
    if (this.context && this.context.generation === raw.generation && this.context.scopeKey === raw.scopeKey &&
        this.context.sessionKey === raw.sessionKey && (this.active || this.busy)) return;
    this.release("scope_changed", true);
    this.context = raw;
    if (!this.api || this.api.apiVersion !== 2 || this.api.generation !== raw.generation) this.discover(false);
    const api = this.api;
    const sessionKey = this.host.sessionKey();
    if (!api || !sessionKey || sessionKey !== raw.sessionKey) return;
    this.connect(api, raw, sessionKey);
  }

  private connect(api: NativeUiApi, ready: ReadyNotice, sessionKey: string): void {
    this.busy = true;
    this.pending = [];
    this.revisions.clear();
    this.terminalRequests.clear();
    this.sequence = -1;
    const history = decodeHistory(api, this.host.history());
    if (!this.warnedVersion && history.unsupported.some((item) => item.reason === "version")) {
      this.warnedVersion = true;
      this.host.warn("AGY history uses a newer UI API version; Native rendering is retained");
    }
    let conn: PresentationConnection | undefined;
    try {
      conn = api.connect({ sessionKey,
        onRequest: (event) => { if (this.busy) this.pending.push(event); else this.receive(event); },
        onClose: () => this.release("consumer_error", false),
      });
    } catch { conn = undefined; }
    if (!conn) {
      this.busy = false;
      this.pending = [];
      this.host.rollback();
      this.host.onLegacy(false); // API v1 exists: never mix the legacy channel.
      return;
    }
    this.connection = conn;
    if (conn.snapshot.apiVersion !== 2 || conn.snapshot.generation !== ready.generation ||
        conn.snapshot.sessionKey !== sessionKey || (ready.scopeKey && conn.snapshot.scopeKey !== ready.scopeKey) ||
        !Number.isInteger(conn.snapshot.sequence)) {
      this.fail(conn);
      return;
    }
    this.context = { apiVersion: 2, generation: conn.snapshot.generation, sessionKey: conn.snapshot.sessionKey, scopeKey: conn.snapshot.scopeKey };
    const persisted = history.supported.map((entry) => entry.request);
    const settledIds = new Set(persisted.filter((request) => request.outcome !== "running").map((request) => request.requestId));
    // A reconnect must respect the same terminal fence as an incoming event.
    const runtime = conn.snapshot.requests.filter((request) => !(request?.outcome === "running" && settledIds.has(request.requestId)));
    const requests = mergeRequests(persisted, runtime);
    for (const request of requests) {
      this.revisions.set(request.requestId, request.revision);
      if (settledIds.has(request.requestId) || isTerminal(request.outcome)) this.terminalRequests.add(request.requestId);
    }
    this.sequence = conn.snapshot.sequence;
    try {
      if (!this.host.prepare(requests, history.supported)) { this.fail(conn); return; }
      if (!conn.claim()) { this.fail(conn); return; }
      if (!this.host.commit(history.supported)) { this.fail(conn); return; }
    } catch {
      this.fail(conn);
      return;
    }
    this.busy = false;
    this.active = true;
    const runtimeIds = new Set(runtime.map((request) => request.requestId));
    try { for (const request of requests) this.host.update(request, runtimeIds.has(request.requestId)); }
    catch { this.fail(conn); return; }
    const pending = this.pending.splice(0).sort((a, b) => a.sequence - b.sequence);
    for (const event of pending) this.receive(event);
  }

  private receive(event: RequestEvent): void {
    if (this.stopped || !this.connection || !this.context || !this.active) return;
    if (event.apiVersion !== 2 || event.generation !== this.context.generation ||
        event.sessionKey !== this.context.sessionKey || event.scopeKey !== this.context.scopeKey ||
        !Number.isInteger(event.sequence) || event.sequence <= this.sequence || !validRequest(event.request)) return;

    this.sequence = event.sequence;
    const previous = this.revisions.get(event.request.requestId) ?? 0;
    if (event.request.revision <= previous) return;
    // A terminal request may receive richer terminal facts, but a late running snapshot can never revive it.
    if (this.terminalRequests.has(event.request.requestId) && event.request.outcome === "running") return;
    if (isTerminal(event.request.outcome)) this.terminalRequests.add(event.request.requestId);
    this.revisions.set(event.request.requestId, event.request.revision);
    try { this.host.update(event.request, true); }
    catch { this.fail(this.connection); }
  }

  private fail(conn: PresentationConnection): void {
    this.busy = false;
    this.active = false;
    this.pending = [];
    try { this.host.rollback(); } catch {}
    this.connection = undefined;
    try { conn.close(); } catch {}
    this.host.onLegacy(false);
    this.host.warn("AGY UI handoff failed; Native history rendering remains enabled");
  }

  private release(_reason: CloseReason, closeConnection: boolean): void {
    const conn = this.connection;
    this.connection = undefined;
    this.active = false;
    this.busy = false;
    this.pending = [];
    this.sequence = -1;
    this.revisions.clear();
    this.terminalRequests.clear();
    try { this.host.rollback(); } catch {}
    if (closeConnection && conn) { try { conn.close(); } catch {} }
  }

  /** Abort an active handoff after a runtime host mount failure; performs the same rollback/close path. */
  abort(): void {
    if (this.connection) this.fail(this.connection);
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.release("released", true);
    this.offReady?.();
    this.offReady = undefined;
    this.host.onLegacy(false);
    this.api = undefined;
    this.context = undefined;
  }
}

const isTerminal = (outcome: RequestOutcome): boolean =>
  outcome === "completed" || outcome === "failed" || outcome === "cancelled" || outcome === "interrupted";

const PHASES = new Set<Phase>(["connecting", "thinking", "executing", "writing", "waiting_permission", "waiting_answer", "cancelling", "idle"]);
const OUTCOMES = new Set<RequestOutcome>(["running", "completed", "failed", "cancelled", "interrupted", "unknown"]);
const STATUSES = new Set<ToolStatus>(["pending", "in_progress", "completed", "failed", "cancelled", "interrupted"]);
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const validNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isJson = (v: unknown): v is Json => v === null || typeof v === "string" || typeof v === "boolean" ||
  validNum(v) || (Array.isArray(v) ? v.every(isJson) : isObj(v) && Object.values(v).every(isJson));

/** Validate the consumer-visible snapshot shape without importing producer code. */
export function validRequest(value: unknown): value is RequestSnapshot {
  if (!isObj(value) || typeof value.requestId !== "string" || !value.requestId ||
      !Number.isInteger(value.revision) || (value.revision as number) < 1 ||
      !(value.outcome && OUTCOMES.has(value.outcome as RequestOutcome)) ||
      !(value.phase && PHASES.has(value.phase as Phase)) || !Array.isArray(value.tools) ||
      !(value.boundaryEntryId === null || typeof value.boundaryEntryId === "string") ||
      (value.phaseDetail !== undefined && typeof value.phaseDetail !== "string")) return false;
  if (value.startedAt !== undefined && !validNum(value.startedAt)) return false;
  if (value.endedAt !== undefined && !validNum(value.endedAt)) return false;
  return value.tools.every((tool) => isObj(tool) && typeof tool.toolCallId === "string" &&
    Number.isSafeInteger(tool.order) && (tool.order as number) >= 0 &&
    Number.isSafeInteger(tool.segment) && (tool.segment as number) >= 0 &&
    Number.isSafeInteger(tool.afterContentIndex) && (tool.afterContentIndex as number) >= -1 &&
    typeof tool.toolName === "string" &&
    !!tool.toolName && isObj(tool.args) && isJson(tool.args) && STATUSES.has(tool.status as ToolStatus) &&
    (tool.rawName === undefined || typeof tool.rawName === "string") &&
    (tool.argsSummary === undefined || typeof tool.argsSummary === "string") &&
    (tool.outputText === undefined || typeof tool.outputText === "string") &&
    (tool.outputTruncated === undefined || typeof tool.outputTruncated === "boolean") &&
    ["exitCode", "observedStartAt", "endedAt", "durationMs"].every((k) => tool[k] === undefined || validNum(tool[k])));
}

/** Decode using the API implementation; unsupported history remains available to the Native base renderer. */
export function decodeHistory(api: NativeUiApi, entries: readonly HistoryEnvelope[]): { supported: DecodedEntry[]; unsupported: Array<{ entry: HistoryEnvelope; reason: "version" | "malformed" | "type" }> } {
  const supported: DecodedEntry[] = [];
  const unsupported: Array<{ entry: HistoryEnvelope; reason: "version" | "malformed" | "type" }> = [];
  for (const entry of entries) {
    let result: HistoryResult;
    try { result = api.decodeHistory(entry); } catch { result = { kind: "unsupported", reason: "malformed" }; }
    if (!isObj(result) || (result.kind !== "supported" && result.kind !== "unsupported")) {
      result = { kind: "unsupported", reason: "malformed" };
    }
    if (result.kind === "supported" && validRequest(result.request)) {
      supported.push({ entry, request: result.request, legacy: result.legacy });
    } else {
      unsupported.push({ entry, reason: result.kind === "unsupported" ? result.reason : "malformed" });
    }
  }
  return { supported, unsupported };
}

/** Higher revision wins per requestId. Equal revisions are idempotent: first accepted value remains. */
export function mergeRequests(...sources: readonly (readonly RequestSnapshot[])[]): RequestSnapshot[] {
  const byId = new Map<string, RequestSnapshot>();
  for (const source of sources) for (const request of source) {
    if (!validRequest(request)) continue;
    const current = byId.get(request.requestId);
    if (!current || request.revision > current.revision) byId.set(request.requestId, request);
  }
  return [...byId.values()].sort((a, b) => a.requestId.localeCompare(b.requestId));
}
