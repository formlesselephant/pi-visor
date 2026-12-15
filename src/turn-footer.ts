import type { ActivitySnapshot } from "./request-lifecycle.js";

/** UI-only custom entries: never custom_message, never part of model context. */
export const FOOTER_TYPE = "pi-visor:turn-footer";
export interface FooterData {
  schemaVersion: 1;
  boundaryEntryId: string;
  target: { kind: "answer" | "terminal"; entryId: string };
  outcome: NonNullable<ActivitySnapshot["outcome"]>;
  durationMs?: number;
}
export interface FooterEntry {
  type: string; id: string; customType?: string; data?: unknown; timestamp?: string;
  message?: { role?: string; content?: unknown; stopReason?: string; timestamp?: number };
}
export interface FooterBackend {
  sessionKey(): string | undefined;
  branch(): readonly FooterEntry[];
  append(data: FooterData): void;
}
export interface FooterFence { sessionKey: string; path: string; activityId: number }
export interface StoredFooter { entryId: string; data: FooterData }
const outcomes = new Set(["completed", "failed", "cancelled", "interrupted", "unknown"]);
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
export function footerKey(data: FooterData): string {
  return JSON.stringify([data.boundaryEntryId, data.target.kind, data.target.entryId]);
}
export function decodeFooter(value: unknown): FooterData | undefined {
  if (!object(value) || value.schemaVersion !== 1 || typeof value.boundaryEntryId !== "string" || !value.boundaryEntryId ||
      !object(value.target) || typeof value.target.kind !== "string" || !["answer", "terminal"].includes(value.target.kind) ||
      typeof value.target.entryId !== "string" || !value.target.entryId || typeof value.outcome !== "string" || !outcomes.has(value.outcome) ||
      (value.durationMs !== undefined && (typeof value.durationMs !== "number" || !Number.isFinite(value.durationMs) || value.durationMs < 0))) return;
  return { schemaVersion: 1, boundaryEntryId: value.boundaryEntryId,
    target: { kind: value.target.kind as "answer" | "terminal", entryId: value.target.entryId },
    outcome: value.outcome as FooterData["outcome"], ...(value.durationMs === undefined ? {} : { durationMs: value.durationMs as number }) };
}
export function isFinalBody(message: FooterEntry["message"]): boolean {
  return !!message && message.role === "assistant" && (message.stopReason === "stop" || message.stopReason === "length") &&
    Array.isArray(message.content) && !message.content.some((b) => b?.type === "toolCall") &&
    message.content.some((b) => b?.type === "text" && typeof b.text === "string" && !!b.text.trim());
}
function validAssociation(data: FooterData, branch: readonly FooterEntry[], metadataIndex: number): boolean {
  const boundary = branch.findIndex((e) => e.id === data.boundaryEntryId);
  const target = branch.findIndex((e) => e.id === data.target.entryId);
  const entry = branch[boundary];
  if (boundary < 0 || target < boundary || target >= metadataIndex ||
      !(entry.type === "message" && entry.message?.role === "user")) return false;
  if (branch.slice(boundary + 1, metadataIndex).some((e) => e.type === "message" && e.message?.role === "user")) return false;
  // Intermediate stop messages cannot become a final target if another assistant message preceded this marker.
  if (branch.slice(target + 1, metadataIndex).some((e) => e.type === "message" && e.message?.role === "assistant")) return false;
  if (data.target.kind === "answer") return target > boundary && isFinalBody(branch[target].message);
  return target === boundary || branch[target].type === "message" && branch[target].message?.role === "assistant";
}

/** One store per captured mode; no database and no retained SessionManager across session replacement. */
export class TurnFooterStore {
  private activity?: { id: number; sessionKey?: string; startLeaf?: string; startIds: Set<string> };
  private submitting = new Set<string>();
  constructor(private readonly backend: FooterBackend) {}
  begin(id: number): void {
    if (this.activity?.id === id) return;
    const branch = this.backend.branch();
    this.activity = { id, sessionKey: this.backend.sessionKey(), startLeaf: branch.at(-1)?.id, startIds: new Set(branch.map((e) => e.id)) };
  }
  fence(activityId: number): FooterFence | undefined {
    const sessionKey = this.backend.sessionKey();
    if (!sessionKey) return;
    return { sessionKey, path: JSON.stringify(this.backend.branch().map((e) => e.id)), activityId };
  }
  entry(id: string): FooterEntry | undefined { return this.backend.branch().find((e) => e.id === id); }
  entryForMessage(message: object): FooterEntry | undefined { return this.backend.branch().find((e) => e.message === message); }
  records(): StoredFooter[] {
    const branch = this.backend.branch(); const seen = new Set<string>(); const result: StoredFooter[] = [];
    for (let i = 0; i < branch.length; i++) {
      const entry = branch[i]; if (entry.type !== "custom" || entry.customType !== FOOTER_TYPE) continue;
      const data = decodeFooter(entry.data);
      if (!data || !validAssociation(data, branch, i) || seen.has(footerKey(data))) continue;
      // First valid immutable fact wins on a conflicting duplicate; do not silently rewrite or append a repair.
      seen.add(footerKey(data)); result.push({ entryId: entry.id, data });
    }
    return result;
  }
  commit(state: Readonly<ActivitySnapshot> | undefined, boundaryMessage: object | undefined,
    finalMessage: object | undefined, fence: FooterFence | undefined): StoredFooter | undefined {
    if (!state || state.endedAt === undefined || !state.outcome || !this.activity || state.id !== this.activity.id ||
        !fence || fence.activityId !== state.id || this.activity.sessionKey !== fence.sessionKey ||
        JSON.stringify(this.fence(state.id)) !== JSON.stringify(fence)) return;
    const branch = this.backend.branch();
    if (!boundaryMessage) return;
    const boundary = branch.find((e) => e.message === boundaryMessage);
    if (!boundary) return;
    const terminal = finalMessage && branch.find((e) => e.message === finalMessage);
    const final = terminal && isFinalBody(terminal.message) ? terminal : undefined;
    // Never guess the last entry: late Native records may belong to an older request.
    // Without an owned terminal message, the new user entry is the durable terminal marker's anchor.
    const target = terminal || boundary;
    if (!terminal && this.activity.startIds.has(boundary.id) && this.activity.startLeaf !== boundary.id) return;
    const data: FooterData = { schemaVersion: 1, boundaryEntryId: boundary.id,
      target: { kind: final ? "answer" : "terminal", entryId: target.id }, outcome: state.outcome };
    if (state.respondedAt !== undefined && Number.isFinite(state.respondedAt) && Number.isFinite(state.endedAt) && state.endedAt >= state.respondedAt) data.durationMs = state.endedAt - state.respondedAt;
    if (!validAssociation(data, branch, branch.length)) return;
    const key = footerKey(data); const existing = this.records().find((r) => footerKey(r.data) === key);
    if (existing || this.submitting.has(key)) return existing;
    // Recheck immediately before the synchronous append, including branch ancestry and frozen activity identity.
    if (JSON.stringify(this.fence(state.id)) !== JSON.stringify(fence) || this.activity.id !== state.id) return;
    this.submitting.add(key);
    try { this.backend.append(data); }
    catch { /* append may have succeeded before a notification threw; re-read before any later retry. */ }
    finally { this.submitting.delete(key); }
    return this.records().find((r) => footerKey(r.data) === key);
  }
  reset(): void { this.activity = undefined; this.submitting.clear(); }
}
