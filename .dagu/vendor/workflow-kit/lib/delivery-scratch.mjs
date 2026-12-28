import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { directory, EXIT, identifier, lstat, requireThat } from './runtime.mjs';

// Derive the paths from reserved state so the exit handler can recover them
// even if a step was killed before it could record anything. Keep them short
// for tools that create Unix sockets below TMPDIR.
function scratchPath(owner, kind) {
  const uid = process.getuid();
  const key = createHash('sha256').update(`${uid}\0${kind}\0${owner}`).digest('hex').slice(0, 24);
  return `/var/tmp/a4s-${key}`;
}

export function deliveryScratch(owner, kind) {
  const path = scratchPath(owner, kind);
  if (!lstat(path)) mkdirSync(path, { mode: 0o700 });
  const stat = lstat(path);
  requireThat(stat?.isDirectory() && stat.uid === process.getuid() && (stat.mode & 0o777) === 0o700,
    `Expected private delivery scratch at ${path}`, EXIT.unavailable);
  return path;
}

// Unlinking needs write access to the parent. Never chmod regular files
// (which may be hard links to a cache) or follow links out of the tree.
export function writableDirectories(path) {
  const stat = lstat(path);
  if (!stat?.isDirectory() || stat.uid !== process.getuid()) return;
  if ((stat.mode & 0o700) !== 0o700) chmodSync(path, (stat.mode & 0o7777) | 0o700);
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    if (entry.isDirectory()) writableDirectories(join(path, entry.name));
  }
}

export function removeDeliveryTree(path) {
  const options = { recursive: true, force: true };
  try { rmSync(path, options); }
  catch (error) {
    if (!['EACCES', 'EPERM', 'ENOTEMPTY'].includes(error.code)) throw error;
    writableDirectories(path);
    rmSync(path, options);
  }
}

export function removeDeliveryScratch(owner, kind) {
  removeDeliveryTree(scratchPath(owner, kind));
}

// Used only by the Pi launcher. A frozen delivery launch is recoverable by
// finish/cleanup even if Pi and its launcher are killed before EXIT can run.
/** @param {string[]} args */
export function piScratch(args) {
  const [lane, id] = args;
  const dir = lane && isAbsolute(lane) && identifier.test(id ?? '') && resolve(lane, '..', 'attempts', id);
  const managed = dir && lstat(join(dir, 'state.json'))?.isFile();
  const prefix = managed ? join(deliveryScratch(dir, 'pi'), 'pi-') : '/var/tmp/a4s-pi.';
  console.log(mkdtempSync(prefix));
}

export function removeAttemptScratch(dir) {
  removeDeliveryScratch(dir, 'pi');
  removeDeliveryScratch(dir, 'control');
  removeDeliveryScratch(dir, 'attempt');
}

export function removeRunScratch(runState) {
  removeDeliveryScratch(runState, 'prepare');
  const attempts = join(runState, 'attempts');
  if (!directory(attempts, { missing: true })) return;
  for (const entry of readdirSync(attempts, { withFileTypes: true })) {
    if (entry.isDirectory() && identifier.test(entry.name)) removeAttemptScratch(join(attempts, entry.name));
  }
}
