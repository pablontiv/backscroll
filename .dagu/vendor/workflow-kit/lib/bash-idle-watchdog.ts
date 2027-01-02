import { AsyncLocalStorage } from "node:async_hooks";
import type { ChildProcess } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { readdirSync, readFileSync } from "node:fs";
import { createBashToolDefinition, SettingsManager, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

const DEFAULT_IDLE_MINUTES = 15;
const MS_PER_MINUTE = 60_000;
const MAX_TIMER_MS = 2_147_483_647;
const MAX_SAMPLE_MS = 1000;
// Pi can load this file from several paths in one process: a user settings
// entry, project `.pi/extensions/` discovery and pi-delivery's import. Pi
// rejects one tool name from two extension paths, so only the first load in a
// process registers `bash`; every later copy returns before registration.
// Extensions share one realm, so the registry symbol is shared by all copies.
const OWNER = Symbol.for("a4s.bash-idle-watchdog");
type OwnerSlot = { [OWNER]?: object };

function procFile(path: string) {
  // Processes can exit between any two procfs reads; some counters may be restricted.
  try { return readFileSync(path, "utf8"); } catch { return ""; }
}

function processStat(pid: number) {
  const stat = procFile(`/proc/${pid}/stat`);
  // comm is parenthesized and can itself contain spaces and parentheses.
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" "); // Starts at field 3.
  if (!fields[19]) return;
  return {
    parent: Number(fields[1]),
    started: fields[19],
    // Include CPU time of reaped children that may have lived between samples.
    cpu: fields.slice(11, 15).reduce((total, ticks) => total + Number(ticks), 0),
  };
}

function processChildren(pid: number) {
  let threads: string[];
  try { threads = readdirSync(`/proc/${pid}/task`); } catch { return []; }
  return threads.flatMap(tid => procFile(`/proc/${pid}/task/${tid}/children`).trim().split(/\s+/)
    .filter(Boolean).map(Number));
}

type ProcessSample = { started: string; cpu: number; io?: number };

function treeProgress(root: number) {
  const shell = processStat(root);
  if (!shell) return;
  let previous = new Map<number, ProcessSample>();
  return () => {
    const next = new Map<number, ProcessSample>();
    let progressed = false;
    // Keep following already observed descendants if they are reparented.
    // Use start times to avoid following an unrelated process after PID reuse.
    const pending = new Map(previous);
    pending.set(root, shell);
    for (const [pid, expected] of pending) {
      const stat = processStat(pid);
      if (!stat || stat.started !== expected.started) continue;
      const prior = previous.get(pid);
      const before = prior?.started === stat.started ? prior : undefined;
      // Character counters include buffered writes (no fsync needed) and reaped children.
      const counters = procFile(`/proc/${pid}/io`);
      const io = counters ? [...counters.matchAll(/^(?:rchar|wchar): (\d+)$/gm)]
        .reduce((total, match) => total + Number(match[1]), 0) : before?.io;
      next.set(pid, { started: stat.started, cpu: stat.cpu, io });
      if (!before || stat.cpu > before.cpu || (io ?? 0) > (before.io ?? 0)) progressed = true;
      for (const child of processChildren(pid)) {
        if (pending.has(child)) continue;
        const childStat = processStat(child);
        if (childStat?.parent === pid) pending.set(child, childStat);
      }
    }
    previous = next;
    return progressed;
  };
}

export default function bashIdleWatchdog(pi: ExtensionAPI) {
  const configuredMinutes = process.env.PI_BASH_IDLE_TIMEOUT_MIN?.trim();
  const minutes = configuredMinutes ? Number(configuredMinutes) : DEFAULT_IDLE_MINUTES;
  const configuredMs = minutes * MS_PER_MINUTE;
  if (configuredMs === 0) return;

  const slot = globalThis as OwnerSlot;
  if (slot[OWNER]) return;
  const owner = {};
  slot[OWNER] = owner;

  const idleMinutes = configuredMs >= 1 && configuredMs <= MAX_TIMER_MS
    ? minutes
    : DEFAULT_IDLE_MINUTES;
  const idleMs = idleMinutes * MS_PER_MINUTE;
  const sampleMs = Math.max(1, Math.min(idleMs / 4, MAX_SAMPLE_MS));
  const active = new Set<() => void>();
  const clearAll = () => {
    for (const cleanup of active) cleanup();
  };

  // Observe only the child spawned by this invocation, not other concurrent
  // Bash calls or subprocesses owned by Pi. Node 26 exposes the spawn channel.
  const scope = new AsyncLocalStorage<(pid: number) => void>();
  const spawn = channel("tracing:child_process.spawn:end");
  const onSpawn = ({ process: child }: { process: ChildProcess }) => {
    const attach = scope.getStore();
    if (attach) child.once("spawn", () => { if (child.pid) attach(child.pid); });
  };

  const definition = createBashToolDefinition(process.cwd());
  pi.registerTool({
    ...definition,
    defaultActive: false, // Do not add Bash to a session that did not select it.
    // Delegate the result, timeout and cancellation to Pi's stock implementation.
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      const settings = SettingsManager.create(ctx.cwd, undefined, { projectTrusted: ctx.isProjectTrusted() });
      const bash = createBashToolDefinition(ctx.cwd, {
        shellPath: settings.getShellPath(),
        commandPrefix: settings.getShellCommandPrefix(),
      });
      if (signal?.aborted) return bash.execute(toolCallId, params, signal, onUpdate, ctx);

      let progress: (() => boolean) | undefined;
      let sample: NodeJS.Timeout | undefined;
      const cleanup = () => {
        if (!active.delete(cleanup)) return;
        clearTimeout(timer);
        clearInterval(sample);
        signal?.removeEventListener("abort", cleanup);
        if (!active.size && process.platform === "linux") spawn.unsubscribe(onSpawn);
      };
      const timer = setTimeout(() => {
        if (progress?.()) { timer.refresh(); return; }
        clearAll();
        // Keep the launcher diagnostic stable so pinned shims still classify exit 70.
        const message = `bash-idle-watchdog: Bash call ${toolCallId} had ${idleMinutes} min without output updates. Aborting the current Pi operation.`;
        ctx.abort();
        if (ctx.hasUI) ctx.ui.notify(message, "error");
        else console.error(message);
      }, idleMs).unref();
      if (!active.size && process.platform === "linux") spawn.subscribe(onSpawn);
      active.add(cleanup);
      signal?.addEventListener("abort", cleanup, { once: true });

      try {
        return await scope.run(pid => {
          if (!active.has(cleanup) || progress) return;
          progress = treeProgress(pid);
          if (!progress) return;
          progress(); // Baseline before the first poll.
          sample = setInterval(() => { if (progress?.()) timer.refresh(); }, sampleMs).unref();
        }, () => bash.execute(toolCallId, params, signal, update => {
          if (active.has(cleanup)) timer.refresh();
          onUpdate?.(update);
        }, ctx));
      } finally {
        cleanup();
      }
    },
  });

  pi.on("agent_end", clearAll);
  pi.on("session_shutdown", () => {
    clearAll();
    // Reload and session replacement load a new extension runtime in this
    // process; let its first copy register `bash` again.
    if (slot[OWNER] === owner) delete slot[OWNER];
  });
}
