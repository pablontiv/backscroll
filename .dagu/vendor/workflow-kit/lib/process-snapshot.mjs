import { spawn } from 'node:child_process';
import { closeSync, openSync, opendirSync, readSync, readlinkSync, writeFileSync } from 'node:fs';
import { constants } from 'node:os';
import { basename } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export const SNAPSHOT_MS = 1500;
const MAX_OUTPUT = 64 * 1024;
const MAX_TOOL_BYTES = 1024 * 1024;
const MAX_PROCESSES = 32;
const MAX_FDS = 32;
const MAX_RUNTIME_PROBES = 4;

// One budget for all optional probes. Destroy the pipe on abort instead of
// waiting for EOF from a stuck tool (or a child that inherited its stdout).
/** @param {AbortSignal} signal */
function probe(program, args, signal) {
  return new Promise(resolve => {
    if (signal.aborted) return resolve({ text: '', status: 'budget exhausted' });
    const child = spawn(program, args, {
      stdio: ['ignore', 'pipe', 'ignore'], env: { PATH: process.env.PATH, LC_ALL: 'C' },
    });
    const chunks = [];
    let size = 0;
    let done = false;
    const abort = () => finish('budget exhausted', true);
    function finish(status, kill = false) {
      if (done) return;
      done = true;
      signal.removeEventListener('abort', abort);
      if (kill) {
        child.stdout.destroy();
        child.kill('SIGKILL');
        child.unref();
      }
      resolve({ text: status === 'ok' ? Buffer.concat(chunks).toString('utf8') : '', status });
    }
    signal.addEventListener('abort', abort, { once: true });
    child.stdout.on('data', chunk => {
      if (done) return;
      size += chunk.length;
      if (size > MAX_TOOL_BYTES) finish('output limit exceeded', true);
      else chunks.push(chunk);
    });
    child.on('error', error => finish(/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT' ? 'not installed' : 'unavailable'));
    child.on('close', code => finish(code === 0 ? 'ok' : 'unavailable'));
  });
}

function procRead(pid, file, maxBytes = 4096) {
  try {
    const fd = openSync(`/proc/${pid}/${file}`, 'r');
    try {
      const buf = Buffer.alloc(maxBytes + 1);
      const length = readSync(fd, buf);
      if (length <= maxBytes) return buf.toString('utf8', 0, length);
    } finally { closeSync(fd); }
  } catch { /* exited or inaccessible */ }
}

function identity(pid, pgid) {
  const stat = procRead(pid, 'stat');
  const fields = stat?.slice(stat.lastIndexOf(')') + 2).trim().split(' ');
  return Number(fields?.[2]) === pgid ? fields[19] : undefined;
}

function executable(pid) {
  try {
    const name = basename(readlinkSync(`/proc/${pid}/exe`));
    if (/^(?:node(?:js)?|python(?:\d+(?:\.\d+)?)?|bash|dash|sh|sleep)$/.test(name)) return name;
    if (name === 'coreutils' && procRead(pid, 'comm')?.trim() === 'sleep') return 'sleep';
  } catch { /* exited or inaccessible */ }
  return '[redacted]';
}

function descriptors(pid, signal) {
  const lines = [];
  try {
    const dir = opendirSync(`/proc/${pid}/fd`);
    try {
      for (let i = 0; i < MAX_FDS && !signal.aborted; i++) {
        const item = dir.readSync();
        if (!item) break;
        if (!/^\d+$/.test(item.name)) continue;
        try {
          const target = readlinkSync(`/proc/${pid}/fd/${item.name}`);
          const kind = /^(?:socket|pipe):\[\d+\]$|^anon_inode:\[(?:eventpoll|eventfd|timerfd|signalfd|inotify)\]$/.test(target)
            ? target : '[path redacted]';
          lines.push(`${item.name} -> ${kind}`);
        } catch { /* fd closed */ }
      }
    } finally { dir.closeSync(); }
  } catch { /* exited or inaccessible */ }
  return lines.join('\n') || '(none readable)';
}

function socketLines(text, members) {
  const result = [];
  for (const line of text.split('\n')) {
    const match = /^(\w+)\s+([A-Z-]+)\s+(\d+)\s+(\d+)\s+.*\susers:\(\(.*\)\)\s*$/.exec(line);
    if (!match) continue;
    // Only emit matching pid/fd pairs and structural metadata, never Unix
    // socket paths, process names, peers or other processes sharing a socket.
    const owners = [...line.slice(line.lastIndexOf(' users:((')).matchAll(/,pid=(\d+),fd=(\d+)(?=[,)])/g)]
      .filter(([, pid]) => members.has(Number(pid)))
      .map(([, pid, fd]) => `pid=${pid},fd=${fd}`);
    if (owners.length) result.push(`${match.slice(1, 5).join(' ')} ${owners.join(' ')}`);
    if (result.length === 100) break;
  }
  return result.join('\n') || '(none matched)';
}

function reportEnabled(pid) {
  const cmdline = procRead(pid, 'cmdline', 32 * 1024);
  if (!cmdline?.endsWith('\0')) return false;
  // Accept a deliberately narrow Node option prefix. Flags after a script,
  // eval operand, or -- are not evidence that Node installed a handler.
  const flags = new Set();
  for (const arg of cmdline.slice(0, -1).split('\0').slice(1)) {
    if (!arg.startsWith('-') || arg === '-' || arg === '--' || arg === '-e' || arg === '--eval') break;
    if (!/^--report-(?:on-signal|exclude-env|exclude-network|directory=.+|signal=SIGUSR2)$/.test(arg)) return false;
    flags.add(arg);
  }
  if (!flags.has('--report-on-signal') || !flags.has('--report-exclude-env')) return false;
  const caught = /^SigCgt:\s*([\da-f]+)$/mi.exec(procRead(pid, 'status', 16 * 1024) ?? '');
  return !!caught && (BigInt(`0x${caught[1]}`) & (1n << BigInt(constants.signals.SIGUSR2 - 1))) !== 0n;
}

/** Capture a Linux process group into a new, private snapshot file. */
export async function captureProcessSnapshot(pgid, file, reason, { pySpy = false } = {}) {
  if (!Number.isSafeInteger(pgid) || pgid <= 1) throw new Error('Invalid process group');
  const signal = AbortSignal.timeout(SNAPSHOT_MS);
  const ps = await probe('ps', ['-ww', '-eo', 'pid=,ppid=,pgid=,stat=,wchan:48=,etime=,pcpu=,args='], signal);
  const members = new Map();
  const rows = [];
  const sections = [];
  for (const line of ps.text.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+([A-Za-z<+NLs]+)\s+([\w.:-]+)\s+([\d:-]+)\s+(\d+(?:\.\d+)?)(?:\s|$)/.exec(line);
    if (!match || Number(match[3]) !== pgid) continue;
    const pid = Number(match[1]);
    const start = identity(pid, pgid);
    if (start === undefined) continue;
    const exe = executable(pid);
    members.set(pid, { start, exe });
    rows.push(`${match.slice(1, 8).join(' ')} ${exe} [arguments omitted]`);
    const wchan = procRead(pid, 'wchan')?.trim();
    sections.push(`/proc/${pid}/wchan: ${/^\w{1,96}$/.test(wchan ?? '') ? wchan : '(unavailable)'}\n` +
      `/proc/${pid}/fd:\n${descriptors(pid, signal)}`);
    if (members.size === MAX_PROCESSES || signal.aborted) break;
  }
  const sockets = await probe('ss', ['-apnH'], signal);
  sections.push(`ss -apn (matching sockets):\n${sockets.status === 'ok' ? socketLines(sockets.text, members) : sockets.status}`);
  if (pySpy) {
    const candidates = [...members].filter(([, { exe }]) => /^python/.test(exe)).slice(0, MAX_RUNTIME_PROBES);
    const stacks = await Promise.all(candidates.map(async ([pid, { start }]) => {
      if (identity(pid, pgid) !== start) return `py-spy dump pid=${pid}: exited`;
      const dump = await probe('py-spy', ['dump', '--nonblocking', '--pid', String(pid)], signal);
      // Retain Python frame names and source line numbers, not command lines,
      // full file paths, source text, locals, or arbitrary error messages.
      const frames = [...dump.text.matchAll(/^\s{4}([\w.<>]{1,96}) \([^\r\n]*?:(\d{1,9})\)$/gm)].slice(0, 64)
        .map(([, name, line]) => `${name} (line ${line})`);
      return `py-spy dump pid=${pid}:\n${dump.status === 'ok' ? frames.join('\n') || '(no frames)' : dump.status}`;
    }));
    sections.push(...stacks);
  }
  const text = [`pre-kill process snapshot: ${reason === 'idle' ? 'idle' : 'deadline'} (pgid=${pgid})`,
    'ps: PID PPID PGID STAT WCHAN ETIME %CPU ARGS', rows.join('\n') || `(${ps.status === 'ok' ? 'no live members' : ps.status})`,
    ...sections].join('\n\n');
  const bytes = Buffer.from(text + '\n');
  const marker = Buffer.from('\n[truncated]\n');
  writeFileSync(file, bytes.length <= MAX_OUTPUT ? bytes : Buffer.concat([bytes.subarray(0, MAX_OUTPUT - marker.length), marker]),
    { flag: 'wx', mode: 0o600 });

  let reports = 0;
  for (const [pid, { start, exe }] of members) {
    if (signal.aborted || reports === MAX_RUNTIME_PROBES) break;
    if (!/^node(?:js)?$/.test(exe) || executable(pid) !== exe || !reportEnabled(pid) || identity(pid, pgid) !== start) continue;
    try { if (process.kill(pid, 'SIGUSR2')) reports++; } catch { /* exited or inaccessible */ }
  }
  // A wedged event loop may never service SIGUSR2. Give responsive Node
  // processes a bounded opportunity to write before the group is terminated.
  if (reports) await delay(300, undefined, { signal }).catch(() => {});
}
