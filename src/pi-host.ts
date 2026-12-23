import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { ThinkingManager } from "./thinking.js";
import { ToolDisplay, unpatchToolExecutionComponent } from "./tool-display.js";
import { RunGrouping } from "./run-integration.js";
import { TurnBar } from "./turn-bar.js";
import { StatusController } from "./status.js";
import { PlanWidget } from "./plan-widget.js";

/**
 * The only private-host seam. One instance per Visor extension load; every patch it installs is
 * recorded in `undo` and removed in reverse order by `dispose()`. No module-level or global state.
 */
export interface HostStep {
  name: string;
  install(): void;
  dispose(): void;
}

export class PiHost {
  private steps: HostStep[] = [];
  private installed = false;
  readonly thinking = new ThinkingManager();
  readonly status = new StatusController();
  readonly grouping = new RunGrouping(this.status);
  readonly plan = new PlanWidget();
  /** Thinking patch is retried on session_start when the Pi module was not yet loadable. */
  private thinkingPatched = false;

  /** Install steps in order. A failing step unwinds the earlier ones (reverse) and rethrows. */
  install(pi: ExtensionAPI, extra: HostStep[] = []): void {
    if (this.installed) return;
    this.installed = true;
    const turnBar = new TurnBar(this.thinking, this.status);
    const toolDisplay = new ToolDisplay();
    const steps: HostStep[] = [
      { name: "thinking", install: () => { this.thinkingPatched = this.thinking.installPatch(); }, dispose: () => { this.thinking.uninstallPatch(); this.thinkingPatched = false; } },
      { name: "turn-bar", install: () => turnBar.install(pi), dispose: () => turnBar.dispose() },
      { name: "tool-display", install: () => toolDisplay.install(pi), dispose: () => unpatchToolExecutionComponent() },
      { name: "run-grouping", install: () => this.grouping.install(pi, turnBar), dispose: () => this.grouping.dispose() },
      { name: "plan-widget", install: () => this.plan.install(pi), dispose: () => this.plan.dispose() },
      ...extra,
    ];
    const done: HostStep[] = [];
    for (const step of steps) {
      try {
        step.install();
        done.push(step);
      } catch (error) {
        this.steps = done;
        this.dispose();
        throw new Error(`pi-visor host step "${step.name}" failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    this.steps = done;
  }

  /** Retry the thinking patch (session_start), without re-running the other steps. */
  retryThinking(): boolean {
    if (!this.installed || this.thinkingPatched) return this.thinkingPatched;
    this.thinkingPatched = this.thinking.installPatch();
    return this.thinkingPatched;
  }

  /** Reverse-order teardown. Idempotent. */
  dispose(): void {
    if (!this.installed) return;
    this.installed = false;
    for (const step of this.steps.splice(0).reverse()) {
      try { step.dispose(); } catch {}
    }
    this.status.dispose();
  }
}
