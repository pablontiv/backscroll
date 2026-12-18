import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const DEFAULT_IDLE_MINUTES = 15;
const MS_PER_MINUTE = 60_000;
const MAX_TIMER_MS = 2_147_483_647;

export default function bashIdleWatchdog(pi: ExtensionAPI) {
  const configuredMinutes = process.env.PI_BASH_IDLE_TIMEOUT_MIN?.trim();
  const minutes = configuredMinutes ? Number(configuredMinutes) : DEFAULT_IDLE_MINUTES;
  const configuredMs = minutes * MS_PER_MINUTE;
  if (configuredMs === 0) return;

  const idleMinutes = configuredMs >= 1 && configuredMs <= MAX_TIMER_MS
    ? minutes
    : DEFAULT_IDLE_MINUTES;
  const idleMs = idleMinutes * MS_PER_MINUTE;
  const active = new Map<string, { timer: NodeJS.Timeout; cleanup: () => void }>();

  const clearAll = () => {
    for (const call of active.values()) call.cleanup();
  };

  pi.on("tool_execution_start", (event, ctx) => {
    if (event.toolName !== "bash") return;

    const signal = ctx.signal;
    if (signal?.aborted) return;

    const { toolCallId } = event;
    active.get(toolCallId)?.cleanup();
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", cleanup);
      active.delete(toolCallId);
    };
    const timer = setTimeout(() => {
      clearAll();
      const message = `bash-idle-watchdog: Bash call ${toolCallId} had ${idleMinutes} min without output updates. Aborting the current Pi operation.`;
      ctx.abort();
      if (ctx.hasUI) ctx.ui.notify(message, "error");
      else console.error(message);
    }, idleMs).unref();

    active.set(toolCallId, { timer, cleanup });
    signal?.addEventListener("abort", cleanup, { once: true });
  });

  pi.on("tool_execution_update", (event) => {
    if (event.toolName === "bash") active.get(event.toolCallId)?.timer.refresh();
  });

  pi.on("tool_execution_end", (event) => {
    if (event.toolName === "bash") active.get(event.toolCallId)?.cleanup();
  });

  pi.on("agent_end", clearAll);
  pi.on("session_shutdown", clearAll);
}
