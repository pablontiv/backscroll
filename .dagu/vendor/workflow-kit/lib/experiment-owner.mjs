import { readFileSync, readlinkSync, readdirSync } from 'node:fs';
import { positive } from './runtime.mjs';

function procRead(path) {
  try { return readFileSync(path, 'utf8'); }
  catch (error) { if (!['ENOENT', 'ESRCH'].includes(error.code)) throw error; }
}

function processStat(pid) {
  const stat = procRead(`/proc/${pid}/stat`);
  if (stat === undefined) return;
  const [state, ...fields] = stat.slice(stat.lastIndexOf(') ') + 2).trim().split(/\s+/);
  const start = fields[18]; // Linux /proc/PID/stat field 22
  if (!/^\d+$/.test(start ?? '')) throw new Error('Unreadable experiment process identity');
  return { start, dead: state === 'Z' || state === 'X' };
}

function hostIdentity() {
  return {
    machine: readFileSync('/etc/machine-id', 'utf8').trim(),
    boot: readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(),
    namespace: readlinkSync('/proc/self/ns/pid'),
    uid: process.geteuid(),
  };
}

// On the shared graph, launch and after-plan exec the CLI directly from Dagu.
// Local dag.run subgraphs run inside that same Dagu process.
export function experimentOwner() {
  const pid = process.ppid;
  const stat = processStat(pid);
  if (!stat || stat.dead || pid <= 1) throw new Error('Missing experiment root process');
  return { ...hostIdentity(), pid, start: stat.start };
}

export function sameExperimentOwner(owner) {
  const current = experimentOwner();
  return Object.keys(current).every(key => current[key] === owner[key]);
}

export function rootLost(owner) {
  if (!/^[a-f0-9]{32}$/.test(owner?.machine ?? '') || !/^[a-f0-9-]{36}$/.test(owner.boot ?? '') ||
      !/^pid:\[\d+\]$/.test(owner.namespace ?? '') || !Number.isSafeInteger(owner.pid) || owner.pid <= 1 ||
      !/^\d+$/.test(owner.start ?? '')) return false;
  const host = hostIdentity();
  if (owner.machine !== host.machine) return false;
  if (owner.boot !== host.boot) return true;
  // A different UID or PID namespace might not be able to see the owner.
  if (owner.namespace !== host.namespace || owner.uid !== host.uid) return false;
  const stat = processStat(owner.pid);
  return !stat || stat.dead || stat.start !== owner.start;
}

// Killing Dagu does not necessarily kill the step it spawned. Shared lane
// steps receive RUN_STATE, including the frozen after and the recovery runner.
export function experimentProcessesRemain(runState) {
  const marker = `RUN_STATE=${runState}`;
  for (const pid of readdirSync('/proc').filter(name => positive.test(name))) {
    if (Number(pid) === process.pid) continue;
    try {
      if (procRead(`/proc/${pid}/environ`)?.split('\0').includes(marker)) return true;
    } catch (error) {
      if (!['EACCES', 'EPERM'].includes(error.code)) throw error;
    }
  }
  return false;
}
