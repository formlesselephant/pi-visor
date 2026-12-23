import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { ThinkingManager } from "./thinking.js";
import { StatusController, type StatusSink } from "./status.js";
import type { Phase, RequestSnapshot } from "./agy-adapter.js";
import { type ResponseEvidence, RequestLifecycle } from "./request-lifecycle.js";

type Message = { role?: string; timestamp?: number; api?: string; provider?: string; model?: string; stopReason?: string; content?: unknown };
type AssistantBinding = { activityId: number; streamKey?: string };
type MessageMatch = "identity" | "continuity";
type MessageReference = { binding: AssistantBinding; match: MessageMatch };

function assistantStreamKey(message: Message): string | undefined {
  const { timestamp, api, provider, model } = message;
  if (typeof timestamp !== "number" || !Number.isFinite(timestamp) || ![api, provider, model].every((value) => typeof value === "string" && value.length > 0)) return;
  return JSON.stringify([timestamp, api, provider, model]);
}

interface NativeWorkingHost {
  ensure(label: string): void;
  release(label: string, clear: () => void, handoff: boolean): void;
  repaint(): void;
}

/** The sole Visor writer of Pi's native Working message. A display claim is not an active request. */
export class TurnBar {
  private readonly lifecycle = new RequestLifecycle();
  private timer: ReturnType<typeof setInterval> | null = null;
  private ctx: ExtensionContext | null = null;
  private presentationOwned = false;
  private legacyRequest = false;
  private userSeen = false;
  private assistantBinding?: AssistantBinding;
  private messageBindings = new WeakMap<object, MessageReference>();
  // Remember reused envelopes until the session boundary; neither stream can claim a weak match then.
  private streamOwners = new Map<string, AssistantBinding | null>();
  private toolOwners = new Map<string, number>();
  private lastLabel: string | null = null;
  private nativeHost?: NativeWorkingHost;
  private lastDeltaTick = -Infinity;
  private promptPhase: Phase = "thinking";
  constructor(private readonly thinking: ThinkingManager, private readonly status = new StatusController()) {}
  get snapshot() { return this.lifecycle.snapshot; }
  ownsWorkingLabel(label: unknown): label is string {
    return this.lifecycle.active && !this.legacyRequest && typeof label === "string" && label === this.lastLabel;
  }

  bindNativeHost(host: NativeWorkingHost, tui?: { requestRender(force?: boolean): void }): void {
    this.nativeHost = host;
    this.thinking.tui = tui ?? null;
  }
  restoreNativeWorking(): void {
    if (this.lifecycle.active && !this.legacyRequest && this.lastLabel !== null) {
      try { this.nativeHost?.ensure(this.lastLabel); } catch {}
    }
  }

  install(pi: ExtensionAPI): void {
    pi.on("agent_start", this.beginAgentRun as never);
    pi.on("message_start", this.onMessageStart as never);
    pi.on("message_update", this.onMessageUpdate as never);
    pi.on("message_end", this.onMessageEnd as never);
    pi.on("tool_execution_start", this.onThinkingBoundary as never);
    pi.on("ui_prompt_start", this.onUiPromptStart as never);
    pi.on("ui_prompt_end", this.onUiPromptEnd as never);
    pi.on("agent_before_settle", this.onBeforeSettle as never);
    pi.on("agent_settled", this.settleAgentRun as never);
    pi.on("session_start", this.onSessionStart as never);
    pi.on("session_tree", this.invalidate as never);
    pi.on("session_shutdown", this.onShutdown as never);
  }

  private clearWorking = (): void => {
    const label = this.lastLabel;
    this.lastLabel = null;
    if (label === null) return;
    const clear = () => this.ctx?.ui.setWorkingMessage?.(undefined);
    try { if (this.nativeHost) this.nativeHost.release(label, clear, this.legacyRequest); else clear(); } catch {}
  };
  private readonly sink: StatusSink = {
    write: (label) => {
      if (label === this.lastLabel) return;
      try { this.ctx?.ui.setWorkingMessage?.(label); this.lastLabel = label; } catch {}
    },
    clear: this.clearWorking,
  };
  private tick = (): void => {
    const state = this.snapshot;
    if (!this.lifecycle.active || !state || !this.ctx || this.legacyRequest) return;
    this.status.update(state.source, {
      phase: state.phase, waiting: state.respondedAt === undefined,
      startedAt: state.submittedAt, now: Date.now(),
    }, this.sink, true);
    this.restoreNativeWorking();
  };
  private requestTick(firstResponse = false): void {
    const now = Date.now();
    if (!firstResponse && now - this.lastDeltaTick < 500) return;
    this.lastDeltaTick = now;
    this.tick();
  }
  private startActivity(): void {
    this.status.release("agy"); this.status.release("pi");
    this.clearWorking();
    this.lifecycle.start();
    this.assistantBinding = undefined;
    this.status.acquire("pi");
    this.lastDeltaTick = -Infinity;
    this.tick();
  }
  private beginAgentRun = (_e: unknown, ctx: ExtensionContext): void => {
    if (this.lifecycle.active) return;
    this.ctx = ctx;
    // Public selected-model metadata, not Native private state. Legacy Native keeps its renderer/Working writer.
    this.legacyRequest = !this.presentationOwned && ctx.model?.api === "agy-native";
    this.userSeen = false;
    this.startActivity();
    this.thinking.resetForNewRun(ctx);
    if (!this.legacyRequest) this.startTimer();
  };
  private startTimer(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.tick();
      // Refresh visible elapsed times without invalidating historic rows or native tool bodies.
      try { this.nativeHost?.repaint(); } catch {}
    }, 500);
    this.timer.unref?.();
  }
  private onMessageStart = (event: { message?: Message }): void => {
    const message = event.message;
    if (!this.lifecycle.active || !message) return;
    if (message.role === "user") {
      if (this.userSeen) this.startActivity();
      this.userSeen = true;
      return;
    }
    if (message.role !== "assistant") return;
    const existing = this.bindingOf(message);
    if (existing && (existing.binding !== this.assistantBinding || existing.match !== "identity")) return;
    if (!existing) {
      const streamKey = assistantStreamKey(message);
      const binding = this.assistantBinding = { activityId: this.snapshot!.id, streamKey };
      if (streamKey !== undefined) this.streamOwners.set(streamKey, this.streamOwners.has(streamKey) ? null : binding);
    }
    this.bindMessage(message, "identity");
    this.thinking.beginMessage(message);
    this.lifecycle.piEnd(undefined);
    this.observeMessageResponse(message);
  };
  private bindingOf(message: Message) {
    return this.messageBindings.get(message) ?? (Array.isArray(message.content) ? this.messageBindings.get(message.content) : undefined);
  }
  private bindMessage(message: Message, match: MessageMatch): void {
    if (!this.assistantBinding) return;
    const reference = { binding: this.assistantBinding, match };
    this.messageBindings.set(message, reference);
    if (Array.isArray(message.content)) this.messageBindings.set(message.content, reference);
  }
  private messageMatch(message: Message | undefined): MessageMatch | undefined {
    const active = this.assistantBinding;
    if (!message || message.role !== "assistant" || !active || active.activityId !== this.snapshot?.id) return;
    const bound = this.bindingOf(message);
    if (bound) return bound.binding === active ? bound.match : undefined;
    // Some Pi providers (including Faux) replace content arrays and the final message. The
    // active message_start and its unique public envelope suffice for normal stream processing,
    // but not for using an empty thinking_start as positive first-response evidence.
    const key = assistantStreamKey(message);
    if (key !== undefined && key === active.streamKey && this.streamOwners.get(key) === active) return "continuity";
  }
  /** Read-only floor for a Run; neither an old tool nor an unowned call can borrow this activity. */
  respondedAtForTool(toolCallId: string, activityId?: number): number | undefined {
    const state = this.snapshot;
    return state && state.endedAt === undefined && state.id === activityId && this.toolOwners.get(toolCallId) === activityId
      ? state.contentRespondedAt : undefined;
  }
  private observeResponse(phase: Phase, evidence: ResponseEvidence): boolean {
    const first = this.snapshot?.respondedAt === undefined;
    this.lifecycle.response(phase, evidence);
    return first;
  }
  private observeMessageResponse(message: Message, event?: { type?: string; delta?: string; contentIndex?: number }, allowEmptyThinkingStart = false): void {
    const { type, delta, contentIndex } = event ?? {};
    const blocks = Array.isArray(message.content) ? message.content : [];
    const thinkingBlock = type === "thinking_start" && typeof contentIndex === "number" && Number.isInteger(contentIndex) && contentIndex >= 0
      ? blocks[contentIndex] : undefined;
    const explicitThinking = allowEmptyThinkingStart && thinkingBlock?.type === "thinking" && typeof thinkingBlock.thinking === "string";
    const call = blocks.some((b) => b?.type === "toolCall" && b.id && b.name);
    for (const block of blocks) if (block?.type === "toolCall" && typeof block.id === "string") this.toolOwners.set(block.id, this.snapshot!.id);
    const text = blocks.some((b) => b?.type === "text" && typeof b.text === "string" && b.text.trim());
    const thinking = blocks.some((b) => b?.type === "thinking" && typeof b.thinking === "string" && b.thinking.trim());
    const meaningfulDelta = typeof delta === "string" && delta.trim().length > 0 && (type === "text_delta" || type === "thinking_delta");
    const actual = call || text || thinking || meaningfulDelta;
    if (!actual && !explicitThinking) return;
    this.requestTick(this.observeResponse(call ? "executing" : explicitThinking || type === "thinking_delta" || (!text && thinking) ? "thinking" : "writing",
      actual ? "content-or-tool" : "thinking-start"));
  }
  private onMessageUpdate = (event: { message?: Message; assistantMessageEvent?: { type?: string; delta?: string; contentIndex?: number } }): void => {
    if (!this.lifecycle.active || !this.ctx || !event.message) return;
    const match = this.messageMatch(event.message);
    if (!match) return;
    const ev = event.assistantMessageEvent;
    // Remember accepted partial references for a later message_end (Faux aborts can change
    // the timestamp). Continuity evidence stays continuity-only even when the array repeats.
    this.bindMessage(event.message, match);
    this.thinking.trackMessageUpdate(ev?.type, ev?.delta, event.message, ev?.contentIndex);
    this.observeMessageResponse(event.message, ev, match === "identity");
  };
  private onThinkingBoundary = (event: { message?: unknown; toolCallId?: string; toolName?: string }): void => {
    if (!this.lifecycle.active || !event.toolCallId || !event.toolName) return;
    const owner = this.toolOwners.get(event.toolCallId);
    if (owner !== undefined && owner !== this.snapshot?.id) return;
    this.toolOwners.set(event.toolCallId, this.snapshot!.id);
    this.observeResponse("executing", "content-or-tool");
    this.thinking.freezeForBoundary(event.message);
    this.tick();
  };
  private onUiPromptStart = (event: { message?: unknown; kind?: string }): void => {
    if (!this.lifecycle.active) return;
    this.promptPhase = this.snapshot!.phase;
    if (this.snapshot!.source === "pi") this.lifecycle.prompt(event.kind === "confirm" ? "waiting_permission" : "waiting_answer");
    this.thinking.freezeForBoundary(event.message);
    this.tick();
  };
  private onUiPromptEnd = (): void => {
    if (!this.lifecycle.active) return;
    if (this.snapshot!.source === "pi") this.lifecycle.prompt(this.promptPhase);
    this.tick();
  };
  private onMessageEnd = (event: { message?: Message }): void => {
    if (!this.lifecycle.active || !event.message || !this.messageMatch(event.message)) return;
    this.observeMessageResponse(event.message);
    this.lifecycle.piEnd(event.message.stopReason);
    this.thinking.finalizeMessage(event.message as Record<string, unknown>);
    this.assistantBinding = undefined;
    this.tick();
  };
  private onBeforeSettle = (event: { outcome?: string; continue?: boolean }): void => {
    if (event.outcome || event.continue) this.lifecycle.piBoundary(event.outcome ?? "unknown", event.continue === true);
  };
  private settleAgentRun = (event: { aborted?: boolean }): void => {
    if (!this.lifecycle.settle(event.aborted === true)) return;
    this.stopTimer();
    this.status.release("pi"); this.status.release("agy");
    this.clearWorking();
  };

  /** Receives only normalized, status-eligible public API v1 facts while this consumer actually owns claim. */
  onAgyRequest(request: RequestSnapshot): void {
    if (!this.presentationOwned) return;
    // A still-running old Native transport may publish while the public selected model is ordinary Pi.
    // A display claim alone cannot make that transport the current request (especially with a null boundary).
    if (this.ctx?.model?.api && this.ctx.model.api !== "agy-native") return;
    const branch = this.ctx?.sessionManager.getBranch() ?? [];
    const boundary = [...branch].reverse().find((entry) => entry.type === "message" && entry.message.role === "user")?.id;
    if (!this.lifecycle.agy(request, boundary)) return;
    for (const tool of request.tools) this.toolOwners.set(tool.toolCallId, this.snapshot!.id);
    if (request.tools.some((tool) => !!tool.toolCallId && !!tool.toolName)) this.observeResponse("executing", "content-or-tool");
    this.legacyRequest = false;
    this.status.acquire("agy");
    this.startTimer();
    this.tick();
  }
  setAgyClaim(owned: boolean): void {
    const wasOwned = this.presentationOwned;
    this.presentationOwned = owned;
    if (wasOwned && !owned && this.ctx?.model?.api === "agy-native") this.useLegacyWorking();
    if (wasOwned && !owned && this.snapshot?.source === "agy") this.invalidate();
  }
  useLegacyWorking(): void {
    if (this.ctx?.model?.api !== "agy-native" && this.snapshot?.source !== "agy") return;
    this.legacyRequest = true;
    this.stopTimer();
    this.status.release("pi"); this.status.release("agy");
    this.clearWorking();
  }
  private stopTimer(): void { if (this.timer) clearInterval(this.timer); this.timer = null; }
  private invalidate = (): void => {
    this.stopTimer();
    this.status.release("pi"); this.status.release("agy");
    this.clearWorking(); this.lifecycle.reset();
    this.assistantBinding = undefined; this.messageBindings = new WeakMap(); this.streamOwners.clear(); this.toolOwners.clear();
  };
  private onSessionStart = (_e: unknown, ctx: ExtensionContext): void => {
    this.invalidate(); this.ctx = ctx; this.thinking.ctx = ctx;
  };
  private onShutdown = (): void => this.dispose();
  dispose(): void {
    this.invalidate(); this.ctx = null; this.nativeHost = undefined;
  }
}
