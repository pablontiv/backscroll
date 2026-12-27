import { spawn } from 'node:child_process';
import { fstatSync } from 'node:fs';
import { constants } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { captureProcessSnapshot } from './process-snapshot.mjs';
import { EXIT, options, requireThat } from './runtime.mjs';

const TERM_GRACE_MS = 500;
const MAX_TIMER_MS = 2_147_483_647;
const POLL_MS = 1000;
const DRAIN_POLL_MS = 25;

function groupSignal(pgid, signal) {
  try { return process.kill(-pgid, signal); }
  catch (error) {
    if (error.code !== 'ESRCH') console.error('workflow-kit supervise: cannot signal process group');
    return false;
  }
}

// Let output helpers such as `tee` finish, then stop whatever is still running.
async function clearGroup(pgid) {
  for (const signal of /** @type {const} */ ([0, 'SIGTERM', 'SIGKILL'])) {
    if (!groupSignal(pgid, signal)) return;
    for (let waited = 0; waited < TERM_GRACE_MS; waited += DRAIN_POLL_MS) {
      await delay(DRAIN_POLL_MS);
      if (!groupSignal(pgid, 0)) return;
    }
  }
}

/**
 * Run a command without a shell. Idle means no bytes on stdout or stderr.
 * With `fileOutput`, the command writes straight to the caller's log files and
 * idle means that neither file grew. The command then ends when its own process
 * exits, and anything it left running in its process group is stopped.
 * With `parentPid`, the command is cancelled, or never started, once that caller
 * is gone: a synchronous caller cannot forward signals. The caller passes its own
 * PID because it may die before this process can read it.
 * @param {string[]} command
 * @param {{snapshot: string, idleMs?: number, deadlineMs?: number, pySpy?: boolean, fileOutput?: boolean, parentPid?: number, signal?: AbortSignal}} config
 * @returns {Promise<number>}
 */
export async function superviseProcess([program, ...args], { snapshot, idleMs, deadlineMs, pySpy, fileOutput, parentPid, signal }) {
  requireThat(process.platform === 'linux', 'supervise requires Linux');
  requireThat(program && snapshot && (idleMs !== undefined || deadlineMs !== undefined),
    'supervise requires a command, a snapshot path, and an idle or deadline limit');
  for (const ms of [idleMs, deadlineMs]) {
    requireThat(ms === undefined || (Number.isSafeInteger(ms) && ms > 0 && ms <= MAX_TIMER_MS),
      'supervise limits must be positive integer milliseconds within the Node timer range');
  }
  requireThat(!fileOutput || [1, 2].every(fd => fstatSync(fd).isFile()),
    'supervise --file-output requires stdout and stderr to be regular files');
  const orphaned = () => parentPid !== undefined && process.ppid !== parentPid;
  if (signal?.aborted || orphaned()) return cancellationStatus(signal);

  const output = fileOutput ? 'inherit' : 'pipe';
  const child = spawn(program, args, { detached: true, stdio: ['inherit', output, output] });
  const pgid = child.pid;
  return new Promise(resolve => {
    let stopping = false;
    let idleTimer;
    let deadlineTimer;
    let pollTimer;
    const clear = () => {
      clearTimeout(idleTimer);
      clearTimeout(deadlineTimer);
      clearInterval(pollTimer);
      signal?.removeEventListener('abort', cancel);
    };
    /** @param {'idle'|'deadline'|'cancel'} reason */
    async function stop(reason) {
      if (stopping || !pgid) return;
      stopping = true;
      clear();
      if (reason !== 'cancel') {
        try { await captureProcessSnapshot(pgid, snapshot, reason, { pySpy }); }
        catch { console.error('workflow-kit supervise: snapshot unavailable'); }
      }
      if (groupSignal(pgid, 'SIGTERM')) {
        await delay(TERM_GRACE_MS);
        groupSignal(pgid, 'SIGKILL');
      }
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.unref();
      resolve(reason === 'idle' ? EXIT.bashIdle : reason === 'deadline' ? EXIT.deadline : cancellationStatus(signal));
    }
    const cancel = () => { void stop('cancel'); };
    const resetIdle = () => {
      if (!idleMs || stopping) return;
      if (idleTimer) idleTimer.refresh();
      else idleTimer = setTimeout(() => {
        // The log may have grown since the last poll.
        if (fileOutput && logGrew()) resetIdle();
        else void stop('idle');
      }, idleMs);
    };
    let size = 0;
    const logGrew = () => {
      let current;
      // An unreadable log shows no progress; the idle limit still applies.
      try { current = fstatSync(1).size + fstatSync(2).size; } catch { return false; }
      const grew = current !== size;
      size = current;
      return grew;
    };
    if (child.stdout && child.stderr) {
      for (const [input, target] of /** @type {const} */ ([[child.stdout, process.stdout], [child.stderr, process.stderr]])) {
        input.on('data', resetIdle);
        input.pipe(target, { end: false });
      }
    }
    if (fileOutput || parentPid !== undefined) {
      if (fileOutput) logGrew();
      pollTimer = setInterval(() => {
        if (orphaned()) cancel();
        else if (fileOutput && logGrew()) resetIdle();
      }, POLL_MS);
    }
    child.once('error', () => {
      if (stopping) return;
      clear();
      console.error('workflow-kit supervise: command could not start');
      resolve(EXIT.unavailable);
    });
    child.once(fileOutput ? 'exit' : 'close', async (code, exitSignal) => {
      if (stopping) return;
      stopping = true;
      clear();
      if (fileOutput && pgid) await clearGroup(pgid);
      resolve(code ?? 128 + (constants.signals[exitSignal] ?? 0));
    });
    signal?.addEventListener('abort', cancel, { once: true });
    resetIdle();
    if (deadlineMs) deadlineTimer = setTimeout(() => { void stop('deadline'); }, deadlineMs);
  });
}

function cancellationStatus(signal) {
  return 128 + (signal?.reason === 'SIGINT' ? constants.signals.SIGINT : constants.signals.SIGTERM);
}

export async function supervise(args) {
  const end = args.indexOf('--');
  requireThat(end >= 0, 'Usage: supervise --snapshot FILE [--idle-ms N] [--deadline-ms N] [--file-output] [--parent-pid N] [--py-spy] -- COMMAND [ARGS...]');
  const { values } = options(args.slice(0, end), {
    snapshot: { type: 'string' }, 'idle-ms': { type: 'string' }, 'deadline-ms': { type: 'string' }, 'py-spy': { type: 'boolean' }, 'file-output': { type: 'boolean' },
    'parent-pid': { type: 'string' },
  });
  const abort = new AbortController();
  const interrupt = () => abort.abort('SIGINT');
  const terminate = () => abort.abort('SIGTERM');
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', terminate);
  try {
    return await superviseProcess(args.slice(end + 1), {
      snapshot: values.snapshot,
      idleMs: values['idle-ms'] === undefined ? undefined : Number(values['idle-ms']),
      deadlineMs: values['deadline-ms'] === undefined ? undefined : Number(values['deadline-ms']),
      pySpy: values['py-spy'], fileOutput: values['file-output'],
      parentPid: values['parent-pid'] === undefined ? undefined : Number(values['parent-pid']), signal: abort.signal,
    });
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', terminate);
  }
}
