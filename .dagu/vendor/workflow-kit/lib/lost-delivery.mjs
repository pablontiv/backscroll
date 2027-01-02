// Worker-local reconciliation. Dagu supplies the lost root identity, not
// custody of the checkout or proof that its orphaned steps have stopped.
import { mkdtempSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { dagu, remoteDagu } from './dagu.mjs';
import { git, gitRun, gh, reservation } from './delivery.mjs';
import { context, json, lostDeliveryDirectory, oid, readFile, readJson, reservationOwner, sharedDeliveryDag, writeJson } from './lane.mjs';
import { noticeId, relayNotice } from './notice-relay.mjs';
import { directory, EXIT, identifier, locked, lstat, positive, requireThat } from './runtime.mjs';

export const workerLeaseExpired = error => /\bdistributed run lease expired\b/.test(error ?? '');
export const lostWorkerNoticeId = (dag, runId, finishedAt) => noticeId(['worker-lost', dag, runId, Date.parse(finishedAt)]);
const param = (row, name) => new RegExp(`(?:^|[\\s"])${name}="?([^"\\s]+)(?=$|[\\s"])`).exec(row.params ?? '')?.[1];

// A worker can be gone while one of its commands (including an adopted
// child) survives. Match exact run identifiers and checkout/state paths.
function processesRemain(c, path) {
  const paths = [c.runState, path, c.sessions];
  const inside = value => paths.some(path => value === path || value === `${path} (deleted)` || value.startsWith(`${path}/`));
  const inspect = action => {
    try { return action(); }
    // Kernel-protected processes (e.g. login agents) need not expose their
    // environment or cwd. Still check their public command line and other
    // available process attributes rather than treating them as run processes.
    catch (error) { if (!['ENOENT', 'ESRCH', 'EACCES', 'EPERM'].includes(error.code)) throw error; }
  };
  const markers = new Set([`RUN_ID=${c.runId}`, `DAG_RUN_ID=${c.runId}`, `DAG_RUN_ROOT_ID=${c.runId}`,
    `RUN_STATE=${c.runState}`, `WORKTREE=${path}`, `SESSIONS=${c.sessions}`]);
  for (const pid of readdirSync('/proc').filter(name => positive.test(name))) {
    if (Number(pid) === process.pid) continue;
    const proc = `/proc/${pid}`;
    try {
      if (statSync(proc).uid !== process.geteuid()) continue;
      const argv = readFileSync(join(proc, 'cmdline'), 'utf8').split('\0').filter(Boolean);
      if (!argv.length) continue; // Kernel task or zombie.
      const env = inspect(() => readFileSync(join(proc, 'environ'), 'utf8'));
      const cwd = inspect(() => readlinkSync(join(proc, 'cwd')));
      if (env?.split('\0').some(value => markers.has(value)) || argv.some(value => inside(value) ||
        value === `--run-id=${c.runId}` || value === `--root=${c.dag}:${c.runId}`) ||
        argv.some((value, i) => value === '--run-id' && argv[i + 1] === c.runId) || (cwd && inside(cwd))) return true;
    } catch (error) {
      if (!['ENOENT', 'ESRCH'].includes(error.code)) throw error;
    }
  }
  return false;
}

function exactHistory(dag, id) {
  const rows = json(dagu(['history', dag, '--run-id', id, '--format', 'json', '--from', '1970-01-01', '--limit', '1']));
  const row = Array.isArray(rows) && rows[0];
  requireThat(row?.name === dag && row.dagRunId === id, 'Unreadable authority run history', EXIT.transient);
  return row;
}

function authorityHold(c, lost) {
  try {
    const exact = ['--run-id', c.runId, '--format', 'json'];
    const status = json(dagu(['status', c.dag, ...exact]));
    if (status?.name !== c.dag || status.dagRunId !== c.runId) return 'authority could not verify the exact root run';
    if (['queued', 'running', 'waiting', 'not_started'].includes(status.status)) return `authority reports the root is ${status.status}`;
    // Dagu 2.32 status omits the worker ID, params and end time. The exact
    // history row supplies those; status verifies the current attempt and failure.
    const row = exactHistory(c.dag, c.runId);
    if (row.workerId !== lost.workerId ||
        row.status !== 'failed' || status.status !== 'failed' ||
        !(workerLeaseExpired(row.error) || status.steps?.some(step => workerLeaseExpired(step.error))) ||
        Date.parse(row.finishedAt) !== Date.parse(lost.finishedAt) ||
        (sharedDeliveryDag(c.dag) && param(row, 'LANE') !== c.config.name) ||
        (param(row, 'ISSUE') && param(row, 'ISSUE') !== c.issue)) return 'authority did not confirm the same terminal worker loss';
  } catch { return 'authority run history is unreadable'; }
}

// Include ambiguous intents. A push may already have succeeded and its
// branch may since have been deleted (including after a squash merge).
const publicationHold = c => ['custom-delivery-started', 'pr-ci.json', 'pr-started', 'pr-push-pending', 'lane-after-effects.json', 'experiment-continuation.json']
  .some(name => lstat(join(c.runState, name))) && { reason: 'run has publication or continuation evidence' };

function externalHold(c, r) {
  const journal = publicationHold(c);
  if (journal) return journal;
  try {
    const ref = `refs/heads/${r.branch}`;
    const refs = git(c.config.root, ['ls-remote', '--heads', 'origin', ref, `${ref}-*`]).trim();
    if (refs.split('\n').some(line => {
      const remoteRef = line.split('\t')[1];
      return remoteRef === ref || (remoteRef?.startsWith(`${ref}-`) && oid.test(remoteRef.slice(ref.length + 1)));
    })) return { reason: 'delivery branch was pushed' };
    const pulls = json(gh(c, ['pr', 'list', '--repo', c.config.repo, '--head', r.branch, '--state', 'all', '--json', 'number,state,isCrossRepository']));
    requireThat(Array.isArray(pulls) && pulls.every(pr => Number.isSafeInteger(pr?.number) && pr.number > 0 &&
      ['OPEN', 'CLOSED', 'MERGED'].includes(pr.state) && typeof pr.isCrossRepository === 'boolean'), 'Unverified PR search');
    if (pulls.some(pr => !pr.isCrossRepository)) return { reason: 'a pull request exists for the delivery branch (including closed or merged)' };
  } catch { return { reason: 'remote push or pull request history could not be verified', retry: true }; }
}

function preserveCheckout(c, r, recovery) {
  if (!directory(r.path, { missing: true })) return '';
  requireThat(git(r.path, ['rev-parse', '--show-toplevel']).trim() === r.path, 'Expected the reserved Git checkout');
  const head = git(r.path, ['rev-parse', '--verify', 'HEAD']).trim();
  requireThat(oid.test(head), 'Missing reserved Git commit');
  const bundle = join(recovery, 'checkout.bundle');
  const verified = file => {
    const listed = gitRun(r.path, ['bundle', 'list-heads', file, 'HEAD']);
    return listed.status === 0 && listed.stdout.toString('utf8').trim() === `${head} HEAD` &&
      gitRun(r.path, ['bundle', 'verify', file]).status === 0;
  };
  if (!lstat(bundle) || !verified(bundle)) {
    const stage = mkdtempSync(join(recovery, '.bundle-'));
    try {
      const file = join(stage, 'checkout.bundle');
      git(r.path, ['bundle', 'create', file, 'HEAD']);
      requireThat(verified(file), 'Unverified recovery bundle');
      renameSync(file, bundle);
    } finally { rmSync(stage, { recursive: true, force: true }); }
  }
  return bundle;
}

function reconcile(c, lost) {
  if (!directory(c.state, { missing: true })) return { reason: 'no reservation state was found on this worker' };
  const recovery = lostDeliveryDirectory(c);
  const receiptPath = join(recovery, 'release.json');
  const lease = join(c.state, 'reservations', c.issue);
  const owner = reservationOwner(c.dag, c.runId);
  const currentOwner = () => lstat(lease) && readFile(lease, 1024).trim();
  const released = bundle => ({ released: true, bundle });
  const inspectOwner = () => {
    const ownerNow = currentOwner();
    const receipt = directory(recovery, { missing: true }) ? readJson(receiptPath) : undefined;
    if (!ownerNow && receipt?.issue === c.issue && receipt?.owner === owner) return released(receipt.bundle);
    if (ownerNow !== owner) return { reason: ownerNow ? `reservation now belongs to ${ownerNow}` : 'no reservation owned by this run was found' };
  };
  const previous = inspectOwner();
  if (previous) return previous;
  const hold = authorityHold(c, lost);
  if (hold) return { reason: hold, retry: true };
  const r = reservation(c);
  const alive = { reason: 'a process of the run is still alive on the worker', retry: true };
  if (processesRemain(c, r.path)) return alive;
  const external = externalHold(c, r);
  if (external) return external;
  // Do not hold the lane-wide reservation lock across remote calls or Git
  // packing. This directory belongs only to the run being reconciled.
  directory(recovery, { create: true });
  const bundle = preserveCheckout(c, r, recovery);
  const changed = authorityHold(c, lost);
  if (changed) return { reason: changed, retry: true };
  return locked(c.state, () => {
    const current = inspectOwner();
    if (current) return current;
    if (processesRemain(c, r.path)) return alive;
    const journal = publicationHold(c);
    if (journal) return journal;
    writeJson(receiptPath, { issue: c.issue, owner, bundle });
    unlinkSync(lease);
    return released(bundle);
  }, true);
}

export function reconcileLostDelivery([file, request, sweepId, ...extra]) {
  const lost = json(Buffer.from(request ?? '', 'base64url').toString('utf8'));
  requireThat(!extra.length && file && remoteDagu() && identifier.test(lost?.name ?? '') && identifier.test(lost.dagRunId ?? '') &&
    positive.test(lost.issue ?? '') && identifier.test(sweepId ?? '') && typeof lost.workerId === 'string' &&
    Number.isFinite(Date.parse(lost.finishedAt)), 'Invalid worker delivery reconciliation request');
  requireThat(exactHistory('escalation', sweepId).workerId === lost.workerId,
    'Reservation check must run on the original worker', EXIT.transient);
  const c = context(['lost', '--lane', file, '--dag', lost.name, '--run-id', lost.dagRunId, '--issue', lost.issue], 'delivery');
  requireThat(c.config.name === lost.lane && (c.dag === lost.lane || sharedDeliveryDag(c.dag)), 'Lost run does not match the worker lane');
  let result;
  try { result = reconcile(c, lost); }
  catch (error) {
    console.error(`Lost delivery reconciliation for ${c.dag}/${c.runId}: ${error.code ?? error.message}`);
    result = { reason: 'worker could not verify the reserved checkout, processes or recovery copy', retry: true };
  }
  const recovery = join(lostDeliveryDirectory(c), 'checkout.bundle');
  const status = result.released ? `Reservation released: the authority confirmed the worker loss and no run process or publication was found.${result.bundle ? ` Recover the committed checkout on the worker with git clone ${JSON.stringify(result.bundle)}.` : ' No reserved checkout was present.'}` :
    `Reservation not released: ${result.reason}. If it can later be released, any committed checkout will be saved on the worker at ${recovery}.`;
  const subject = `${c.config.repo}#${c.issue}, owner ${c.dag}/${c.runId}`;
  console.log(`${subject}: ${status}`);
  const id = lostWorkerNoticeId(c.dag, c.runId, lost.finishedAt);
  let noticed = false;
  try {
    const run = json(dagu(['status', 't3-notice', '--run-id', id, '--format', 'json']));
    noticed = run?.name === 't3-notice' && run.dagRunId === id;
  } catch { /* No confirmed notice; let the relay submit or spool it. */ }
  if (!noticed) relayNotice(id, {
    args: [`--project=${lost.project}`, `--title=Worker perdido: ${lost.workerId} — ${c.config.repo}#${c.issue}`, `--dag=${c.dag}`, `--run-id=${c.runId}`],
    message: `Dagu lost worker ${lost.workerId} during delivery of ${subject}.\n\n${status}\n`,
  });
  // One notice per loss; retry the read-only checks when evidence is
  // unavailable or the original run or its processes may still be active.
  if (result.retry) return EXIT.transient;
}
