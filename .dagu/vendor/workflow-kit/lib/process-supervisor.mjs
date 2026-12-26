import { spawn } from 'node:child_process';
import { constants } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { captureProcessSnapshot } from './process-snapshot.mjs';
import { EXIT, options, requireThat } from './runtime.mjs';

const TERM_GRACE_MS = 500;
const MAX_TIMER_MS = 2_147_483_647;

function groupSignal(pgid, signal) {
  try { return process.kill(-pgid, signal); }
  catch (error) {
    if (error.code !== 'ESRCH') console.error('workflow-kit supervise: cannot signal process group');
    return false;
  }
}

/**
 * Run a command without a shell. Idle means no bytes on stdout or stderr.
 * @param {string[]} command
 * @param {{snapshot: string, idleMs?: number, deadlineMs?: number, pySpy?: boolean, signal?: AbortSignal}} config
 * @returns {Promise<number>}
 */
export async function superviseProcess([program, ...args], { snapshot, idleMs, deadlineMs, pySpy, signal }) {
  requireThat(process.platform === 'linux', 'supervise requires Linux');
  requireThat(program && snapshot && (idleMs !== undefined || deadlineMs !== undefined),
    'supervise requires a command, a snapshot path, and an idle or deadline limit');
  for (const ms of [idleMs, deadlineMs]) {
    requireThat(ms === undefined || (Number.isSafeInteger(ms) && ms > 0 && ms <= MAX_TIMER_MS),
      'supervise limits must be positive integer milliseconds within the Node timer range');
  }
  if (signal?.aborted) return cancellationStatus(signal);

  const child = spawn(program, args, { detached: true, stdio: ['inherit', 'pipe', 'pipe'] });
  const pgid = child.pid;
  return new Promise(resolve => {
    let stopping = false;
    let idleTimer;
    let deadlineTimer;
    const clear = () => {
      clearTimeout(idleTimer);
      clearTimeout(deadlineTimer);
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
      child.stdout.destroy();
      child.stderr.destroy();
      child.unref();
      resolve(reason === 'idle' ? EXIT.bashIdle : reason === 'deadline' ? EXIT.deadline : cancellationStatus(signal));
    }
    const cancel = () => { void stop('cancel'); };
    const resetIdle = () => {
      if (!idleMs || stopping) return;
      if (idleTimer) idleTimer.refresh();
      else idleTimer = setTimeout(() => { void stop('idle'); }, idleMs);
    };
    for (const [input, output] of /** @type {const} */ ([[child.stdout, process.stdout], [child.stderr, process.stderr]])) {
      input.on('data', resetIdle);
      input.pipe(output, { end: false });
    }
    child.once('error', () => {
      if (stopping) return;
      clear();
      console.error('workflow-kit supervise: command could not start');
      resolve(EXIT.unavailable);
    });
    child.once('close', (code, exitSignal) => {
      if (stopping) return;
      clear();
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
  requireThat(end >= 0, 'Usage: supervise --snapshot FILE [--idle-ms N] [--deadline-ms N] [--py-spy] -- COMMAND [ARGS...]');
  const { values } = options(args.slice(0, end), {
    snapshot: { type: 'string' }, 'idle-ms': { type: 'string' }, 'deadline-ms': { type: 'string' }, 'py-spy': { type: 'boolean' },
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
      pySpy: values['py-spy'], signal: abort.signal,
    });
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', terminate);
  }
}
