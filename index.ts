import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { PiHost } from "./src/pi-host.js";

const visorActions = ["toggle", "open", "close", "errors", "plan"] as const;
type VisorAction = (typeof visorActions)[number];

// ── Extension entry ──────────────────────────────────────────────────────────
// One Visor instance per extension load. No globalThis singletons: /reload builds a fresh
// instance and the previous one has already unwound its patches on session_shutdown.
export default function visorExtension(pi: ExtensionAPI): void {
  const host = new PiHost();
  try {
    host.install(pi);
  } catch (error) {
    // Host install failed part-way: PiHost already unwound its earlier steps.
    try { console.error("pi-visor: host install failed", error); } catch {}
  }

  pi.on("session_start", () => {
    if (!host.retryThinking()) setTimeout(() => host.retryThinking(), 800);
  });

  pi.registerCommand("visor", {
    description: "Toggle or inspect Pi Visor run groups or plan: /visor [toggle|open|close|errors|plan]",
    getArgumentCompletions: (prefix) => {
      const trimmed = prefix.trim().toLowerCase();
      return visorActions
        .filter((item) => item.startsWith(trimmed))
        .map((item) => ({ value: item, label: item }));
    },
    handler: async (args, ctx) => {
      const token = args.trim().toLowerCase() || "toggle";
      if (!visorActions.includes(token as VisorAction)) {
        ctx.ui.notify("Usage: /visor [toggle|open|close|errors|plan]", "info");
        return;
      }
      if (token === "plan") {
        const affected = host.plan.toggle(ctx);
        host.thinking.tui?.requestRender();
        if (!affected) {
          ctx.ui.notify("pi-visor: no active plan", "info");
        }
        return;
      }
      const affected = host.grouping.control(token as Exclude<VisorAction, "plan">);
      host.thinking.tui?.requestRender();
      if (!affected) {
        ctx.ui.notify("pi-visor: no grouped tool runs, thoughts, or status blocks in current transcript", "info");
      }
    },
  });

  pi.on("session_shutdown", () => {
    host.thinking.clearTui();
    host.dispose();
  });
}
