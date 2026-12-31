import { createHash } from 'node:crypto';
import { dirname, isAbsolute, join } from 'node:path';
import { json, oid, readJson } from './lane.mjs';
import { gateDir } from './rca-gate.mjs';
import { checked, EXIT, identifier, lstat, positive, requireThat, text } from './runtime.mjs';

export const postLandQueue = () => dirname(gateDir());
export const postLandRecordName = /^post-land-[a-f0-9]{64}\.json$/;
export const postLandPath = (c, queue = c.queue ?? postLandQueue()) => join(queue, `post-land-${createHash('sha256')
  .update(`${c.config.repo.toLowerCase()}#${c.issue}`).digest('hex')}.json`);

const validRecord = (c, stop) => stop?.repo === c.config.repo.toLowerCase() && stop.issue === String(c.issue) &&
  positive.test(stop.issue) && identifier.test(stop.lane ?? '') && identifier.test(stop.dag ?? '') &&
  identifier.test(stop.runId ?? '') && typeof stop.commit === 'string' && oid.test(stop.commit) && text(stop.summary) &&
  (stop.kind === 'rca-verification' ? stop.setup === undefined : ['delivered', 'rca-delivered'].includes(stop.kind) && text(stop.setup)) &&
  (stop.root === undefined || (text(stop.root) && isAbsolute(stop.root))) &&
  (stop.cycle === undefined || stop.cycle === null || text(stop.cycle)) &&
  (stop.legacyMtime === undefined || (stop.cycle === undefined && Number.isFinite(stop.legacyMtime))) &&
  (stop.notice === undefined || (text(stop.notice?.thread) && stop.noticeDone === true &&
    typeof stop.notice.link === 'string' && /^https?:\/\/[^\s()<>]+$/.test(stop.notice.link))) &&
  ['closed', 'commentDone', 'noticeDone'].every(key => stop[key] === undefined || typeof stop[key] === 'boolean');

export function postLandHold(c) {
  if (!c.issue) return;
  const stop = readJson(postLandPath(c));
  if (stop === undefined) return;
  requireThat(validRecord(c, stop) && (stop.pendingCycle === undefined ? stop.previous === undefined :
    Number.isSafeInteger(stop.pendingCycle) && stop.pendingCycle > 0 && stop.cycle === undefined &&
    !stop.closed && !stop.commentDone && !stop.noticeDone &&
    (stop.previous === undefined || (validRecord(c, stop.previous) && stop.previous.pendingCycle === undefined &&
      stop.previous.previous === undefined))), 'Invalid manual post-land record', EXIT.transient);
  return stop;
}

// Verification comments are replayed from the RCA job, not the manual setup sweep.
export const postLandPending = stop => Boolean(stop && stop.kind !== 'rca-verification' && !stop.closed && !(stop.commentDone && stop.noticeDone));

const cycleQuery = `query($owner: String!, $repo: String!, $issue: Int!) {
  repository(owner: $owner, name: $repo) {
    nameWithOwner
    issue(number: $issue) {
      number state
      timelineItems(last: 1, itemTypes: [REOPENED_EVENT]) {
        nodes { ... on ReopenedEvent { id createdAt } }
      }
    }
  }
}`;

// updatedAt is not a lifecycle marker: comments and body edits change it too.
// The latest native reopen event changes even if no sweep saw the closure.
export function postLandCycle(c) {
  const [owner, repo] = c.config.repo.split('/');
  const response = json(checked('gh', ['api', 'graphql', '--hostname', 'github.com', '-f', `owner=${owner}`,
    '-f', `repo=${repo}`, '-F', `issue=${c.issue}`, '-f', `query=${cycleQuery}`], EXIT.transient,
  { env: { ...process.env, GH_PROMPT_DISABLED: '1' } }));
  const repository = response?.data?.repository;
  const issue = repository?.issue;
  const nodes = issue?.timelineItems?.nodes;
  requireThat((response?.errors === undefined || (Array.isArray(response.errors) && !response.errors.length)) &&
    repository?.nameWithOwner?.toLowerCase() === c.config.repo.toLowerCase() && issue?.number === Number(c.issue) &&
    ['OPEN', 'CLOSED'].includes(issue.state) && Array.isArray(nodes) && nodes.length <= 1 &&
    (!nodes.length || (text(nodes[0]?.id) && Number.isFinite(Date.parse(nodes[0].createdAt)))),
  'Cannot verify manual post-land issue lifecycle', EXIT.transient);
  return { open: issue.state === 'OPEN', id: nodes[0]?.id ?? null, reopenedAt: Date.parse(nodes[0]?.createdAt) };
}

export function inPostLandCycle(c, stop, cycle) {
  if (!cycle.open || stop.closed) return false;
  if (stop.pendingCycle !== undefined) return !(cycle.reopenedAt > stop.pendingCycle);
  if (stop.cycle !== undefined) return stop.cycle === cycle.id;
  // Legacy #2624 records have no lifecycle anchor. A reopen demonstrably
  // newer than the last record write ends that hold; otherwise keep it.
  const lastWrite = stop.legacyMtime ?? lstat(postLandPath(c))?.mtimeMs;
  return !(cycle.reopenedAt > lastWrite);
}

export function activePostLand(c, stop = postLandHold(c)) {
  // A fresh guard is held even if GitHub cannot yet confirm its cycle.
  return Boolean(stop && !stop.closed && (stop.pendingCycle !== undefined || inPostLandCycle(c, stop, postLandCycle(c))));
}
