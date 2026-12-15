/**
 * Stage V2 · Pi message → Run facts. Pure translation only: no component, no DOM-like mutation, no expansion state.
 * `TranscriptGrouping` (the host seam) calls these and applies the result to `RunModel` and the view.
 */
import type { RunUsage, TaskProgress } from "./run-model.js";

/** The subset of a Pi transcript message this adapter reads. */
export interface PiMessage {
  role: string;
  timestamp?: number;
  stopReason?: string;
  usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
  toolCallId?: string;
  toolName?: string;
  details?: { tasks?: unknown };
  content?: string | Array<{ type: string; id?: string; text?: string }>;
}

export const TASK_TOOLS: ReadonlySet<string> = new Set(["TaskCreate", "TaskUpdate", "TaskList", "TaskGet"]);

/** Finite, positive timestamps only. Anything else is "unknown", never 0. */
export function validTime(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

/** A finite, non-negative usage figure; otherwise undefined (unknown, not zero). */
export function validCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** Tool-call ids an assistant message issues, with the message's start time. */
export function toolCallsOf(message: PiMessage): Array<{ id: string; timestamp?: number; aborted: boolean }> {
  if (message.role !== "assistant" || !Array.isArray(message.content)) return [];
  return message.content
    .filter((block) => block.type === "toolCall" && typeof block.id === "string" && block.id.length > 0)
    .map((block) => ({ id: block.id!, timestamp: validTime(message.timestamp), aborted: message.stopReason === "aborted" }));
}

/** Whether an assistant message asks for tools (so its text belongs to the Run's member flow). */
export function hasToolCall(message: PiMessage | undefined): boolean {
  if (!message) return false;
  const calls = Array.isArray(message.content) && message.content.some((block) => block.type === "toolCall");
  return calls || message.stopReason === "toolUse";
}

/** Usage this one assistant message contributes; undefined when the message carries no usable figures. */
export function usageOf(message: PiMessage): RunUsage | undefined {
  if (message.role !== "assistant" || !message.usage) return undefined;
  const u: RunUsage = {
    input: validCount(message.usage.input),
    cacheRead: validCount(message.usage.cacheRead),
    cacheWrite: validCount(message.usage.cacheWrite),
    output: validCount(message.usage.output),
  };
  return Object.values(u).some((v) => v !== undefined) ? u : undefined;
}

/** Stable identity for one assistant message, used for usage de-duplication (live and rebuilt paths agree). */
export function messageIdentity(message: PiMessage): string {
  const ts = validTime(message.timestamp) ?? 0;
  // Tool-call ids are unique per assistant message, so they disambiguate messages sharing a timestamp.
  const calls = Array.isArray(message.content)
    ? message.content.filter((block) => block.type === "toolCall").map((block) => block.id ?? "").join(",")
    : "";
  return `${ts}|${message.stopReason ?? ""}|${calls}`;
}

/** The task board carried by a task-tool result, de-duplicated by status. Deleted items never count. */
export function taskBoardOf(message: PiMessage): TaskProgress | undefined {
  if (message.role !== "toolResult" || !TASK_TOOLS.has(String(message.toolName ?? ""))) return undefined;
  const board = message.details && Array.isArray(message.details.tasks) ? message.details.tasks as Array<{ status?: string }> : undefined;
  if (!board) return undefined;
  const visible = board.filter((task) => task?.status !== "deleted");
  if (!visible.length) return undefined;
  return { done: visible.filter((task) => task?.status === "completed").length, total: visible.length };
}

/**
 * Lightweight end-summary duration: user → assistant timestamp difference. Missing or non-positive gaps are
 * reported as undefined so the summary omits the segment instead of printing `0s` (Gate decision D).
 */
export function requestDuration(startedAt: number | undefined, endedAt: number | undefined): number | undefined {
  if (startedAt === undefined || endedAt === undefined) return undefined;
  return endedAt >= startedAt ? endedAt - startedAt : undefined;
}
