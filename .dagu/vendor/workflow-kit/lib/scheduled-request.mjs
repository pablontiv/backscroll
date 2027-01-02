import { createHash } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { dagu, remoteDagu } from './dagu.mjs';
import { commentOnce } from './delivery.mjs';
import { oid, readJson, writeJson } from './lane.mjs';
import { directory, EXIT, identifier, locked, positive, repoSlug, requireThat, text } from './runtime.mjs';
import { sameScheduledLanding, scheduledAuthority, scheduledPath, scheduledPending, scheduledQueue,
  scheduledRecordName, scheduledUnavailable, verifyScheduledAuthority } from './scheduled.mjs';

const step = 'accept_scheduled_landing';
const terminal = new Set(['failed', 'aborted', 'rejected', 'skipped', 'partially_succeeded', 'succeeded']);
const idFor = ({ repo, issue, commit }) => 'scheduled-' + createHash('sha256')
  .update(`${repo.toLowerCase()}#${issue}:${commit}`).digest('hex').slice(0, 48);

function requestFrom({ repo, lane, base, issue, dag, runId, commit, verifiedAt, comparisonBase, setup, summary, authority, issueBodyDigest }) {
  requireThat(repoSlug.test(repo) && identifier.test(lane) && /^[\w./-]+$/.test(base ?? '') &&
    typeof issue === 'string' && positive.test(issue) && identifier.test(dag) && identifier.test(runId) && oid.test(commit) &&
    (verifiedAt === undefined ? oid.test(comparisonBase) : oid.test(verifiedAt)) && text(summary) &&
    (setup === undefined || typeof setup === 'string') &&
    (issueBodyDigest === undefined || /^[a-f0-9]{64}$/.test(issueBodyDigest)), 'Invalid scheduled landing request');
  // Do not send paths or mutable journal progress across hosts.
  return { repo, lane, base, issue, dag, runId, commit, verifiedAt, comparisonBase, setup, summary, authority, issueBodyDigest };
}

function submit(record) {
  requireThat(remoteDagu(), 'Scheduled requests need a remote Dagu context', EXIT.unavailable);
  const request = requestFrom(record);
  const id = idFor(request);
  const status = () => {
    try {
      const run = JSON.parse(dagu(['status', 'dispatch', '--run-id', id, '--format', 'json']));
      if (run?.name === 'dispatch' && run.dagRunId === id) return run;
    } catch { /* No confirmed run. */ }
  };
  const run = status();
  if (run?.steps?.some(item => item.name === step && (item.statusLabel ?? item.status) === 'succeeded')) return true;
  if (run) {
    if (terminal.has(run.statusLabel ?? run.status)) dagu(['retry', 'dispatch', '--run-id', id, '--step', step, '--downstream']);
  } else {
    const payload = Buffer.from(JSON.stringify(request)).toString('base64url');
    try { dagu(['enqueue', '--run-id', id, 'dispatch', '--', `SCHEDULED_LANDING=${payload}`]); }
    catch (error) { if (!status()) throw error; }
  }
  return false;
}

// The worker journal stays live until the intake step has committed the
// authority's copy. A lost reply or failed intake is safe to replay.
export function forwardScheduled(path) {
  locked(`${path}.lock`, () => {
    const record = readJson(path);
    if (!record?.workerRequest || !scheduledPending(record)) return;
    requireThat(repoSlug.test(record.repo) && positive.test(record.issue) && path === scheduledPath(record.repo, record.issue),
      'Invalid worker scheduled landing record');
    try {
      if (submit(record)) {
        record.forwarded = true;
        writeJson(path, record);
      }
    } catch (error) {
      console.error(`workflow-kit scheduled landing handoff: ${error.message}`);
      if (record.notices?.registration) return;
      const c = { config: { repo: record.repo }, issue: record.issue, dag: record.dag, runId: record.runId };
      commentOnce(c, 'scheduled-registration', `${record.summary}\n\n${scheduledUnavailable}`);
      (record.notices ??= {}).registration = true;
      writeJson(path, record);
    }
  });
}

export function collectScheduledRequests() {
  const queue = scheduledQueue();
  if (!directory(queue, { missing: true })) return;
  for (const name of readdirSync(queue).filter(name => scheduledRecordName.test(name))) {
    try { forwardScheduled(join(queue, name)); }
    catch (error) { console.error(`workflow-kit scheduled landing outbox: ${error.message}`); }
  }
}

export async function acceptScheduledRequest(payload, runId, dags) {
  requireThat(/^[A-Za-z0-9_-]{1,65536}$/.test(payload), 'Invalid scheduled landing payload');
  const request = requestFrom(JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')));
  requireThat(runId === idFor(request), 'Scheduled landing request does not match its dispatch run');
  const authority = scheduledAuthority(dags, request.authority);
  await verifyScheduledAuthority(authority, dags);
  const queue = scheduledQueue(dags);
  directory(queue, { create: true });
  const path = scheduledPath(request.repo, request.issue, queue);
  locked(`${path}.lock`, () => {
    const current = readJson(path);
    if (sameScheduledLanding(current, request.commit) && !current.workerRequest) return;
    requireThat(!scheduledPending(current) || (current.workerRequest && current.commit === request.commit),
      'An earlier scheduled delivery is still pending', EXIT.transient);
    writeJson(path, { ...request, authority: authority.identity, remoteLanding: true,
      ...(current && { priorCommits: [...(current.priorCommits ?? []), ...(current.commit === request.commit ? [] : [current.commit])] }) });
  });
}
