import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { atomicWrite, locked, text } from './runtime.mjs';

export const LIMIT = 3;
export const OPERATOR_REASONS = Object.freeze(['new-permission', 'spending', 'physical-action', 'unconfirmed-live-cleanup']);

const aliases = new Map([
  ['permission', 'new-permission'],
  ['unconfirmed-hardware-cleanup', 'unconfirmed-live-cleanup'],
]);
const evidencePatterns = new Map([
  ['new-permission', /\b(?:(?:HTTP(?:\/\d+(?:\.\d+)?|\s+Error)?|status(?:\s+code)?)\s*403|requested\s+URL\s+returned\s+error:\s*403|403\s+Forbidden|INSUFFICIENT_SCOPES|permission\s+denied|access\s+denied|not\s+authorized|missing\s+(?:required\s+)?(?:[\w-]+\s+)?scopes?|scopes?\s+(?:required|missing|denied)|insufficient\s+permissions?|new\s+permission|permissions?\s+(?:required|missing|denied))\b/i],
  ['spending', /\b(?:billing\s+limit\s+exceeded|invoice\s+(?:is\s+)?(?:due|overdue|unpaid)|paid\s+plan|credit\s+card|payment\s+required|HTTP(?:\/\d+(?:\.\d+)?|\s+Error)?\s*402)\b|\b(?:charges?|costs?|spend(?:ing)?)\s+\$\s*\d+\b|\b\d+(?:\.\d{2})?\s+(?:USD|EUR|MXN)\b|\$\s*\d+(?:\.\d{2})?\s*(?:\/\s*(?:mo|month|hr|hour|day)|per\s+(?:month|hour|day|request))\b/i],
  ['physical-action', /\b(?:(?:connect|reconnect|unplug|replace|reseat) (?:the )?(?:\w+ ){0,2}cable|(?:requires?|needs?) (?:onsite |on-site )?(?:hardware|physical) access|(?:press|hold) (?:the )?(?:power |reset )?button|(?:manual|onsite|on-site) reboot|power[- ]cycl(?:e|ing))\b/i],
  ['unconfirmed-live-cleanup', /\b(?:(?:PVE|Proxmox|host) still (?:lists|shows|reports) .+|VMID\s*[:#=]?\s*\d+ (?:is |still )?(?:visible|present|listed) after (?:cleanup|removal)|(?:live|hardware) (?:cleanup|removal) (?:could not|cannot) be confirmed)\b/i],
]);

export const operatorReason = reason => aliases.get(reason) ?? reason;

// Match missing or invalid inputs, not a passing log that merely names them.
// Include the action messages emitted by upgradeAdmission.
const kitPrerequisitePatterns = [
  /\b(?:configure an absolute KIT_UPGRADE_DIR|KIT_UPGRADE_DIR\s+(?:is\s+)?(?:missing|unset|not\s+(?:set|configured))|(?:missing|unset)\s+KIT_UPGRADE_DIR)\b/i,
  /\b(?:(?:specify one|add the) full Workflow-kit publication commit|(?:missing|no)\s+(?:full\s+|immutable\s+)?(?:Workflow-kit\s+)?publication (?:commit|reference)|publication (?:commit|reference)\s+(?:is\s+)?missing)\b/i,
  /\b(?:stage a readable worker authorization|correct the worker authorization|(?:missing|no)\s+worker (?:grant|authorization)|worker (?:grant|authorization)\s+(?:is\s+)?missing)\b/i,
  /\b(?:restore worker access to the staged a4s\.git|re-stage the authorized publication)\b/i,
];
export function hasKitPrerequisiteEvidence(evidence) {
  return text(evidence) && kitPrerequisitePatterns.some(pattern => pattern.test(evidence));
}

export function hasVerifiedOperatorEvidence(reason, evidence) {
  return hasKitPrerequisiteEvidence(evidence) ||
    (text(evidence) && (evidencePatterns.get(operatorReason(reason))?.test(evidence) ?? false));
}

export function validateAttemptRecord(record) {
  const errors = [];
  if (!text(record?.cause?.evidence)) errors.push('Cause evidence is required');
  if (!text(record?.change)) errors.push('A description of the change or action is required');
  if (!text(record?.replay)) errors.push('A replay or verification result is required');
  return { valid: errors.length === 0, errors };
}

function withCounters(dir, action) {
  mkdirSync(dir, { recursive: true });
  return locked(dir, () => action(join(dir, 'counters.json')), true);
}

function readCounters(path) {
  let source;
  try {
    source = readFileSync(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return { notices: {} };
    throw new Error('unreadable counter', { cause: error });
  }
  let counters;
  try {
    counters = JSON.parse(source);
  } catch (error) {
    throw new Error('unreadable counter', { cause: error });
  }
  const runList = runs => Array.isArray(runs) && runs.every(text) && new Set(runs).size === runs.length;
  if (!counters || typeof counters !== 'object' || Array.isArray(counters)) throw new Error('invalid counter');
  counters.notices ??= {};
  const record = value => value && typeof value === 'object' && !Array.isArray(value);
  if (!record(counters.notices) || Object.values(counters.notices).some(notice =>
    !text(notice?.startRun) || !record(notice.deliveries) || !Object.values(notice.deliveries).every(record))) {
    throw new Error('invalid notices');
  }
  for (const [key, counter] of Object.entries(counters)) {
    if (key === 'notices') continue;
    if (!counter || !runList(counter.allRuns ?? counter.runs) ||
        !runList(counter.cycleRuns ?? counter.runs)) {
      throw new Error('invalid counter');
    }
    counter.allRuns ??= counter.runs;
    counter.cycleRuns ??= [...counter.runs];
    if (counter.notified && !runList(counter.updates)) counter.updates = [...counter.cycleRuns];
    delete counter.runs;
    delete counter.reopened;
  }
  return counters;
}

const canonicalRepo = repo => typeof repo === 'string' ? repo.toLowerCase() : undefined;
const causeKey = (repo, cause) => `cause:${repo}:${cause}`;
const issueKey = (repo, issue) => `issue:${repo}#${issue}`;

function suppress(dir, event, decision) {
  appendFileSync(join(dir, 'suppressed.jsonl'), JSON.stringify({ at: new Date().toISOString(), event: event ?? null, ...decision }) + '\n');
  return decision;
}

export function recordDeferredIncident(dir, event, reason, notice = undefined) {
  // Notice delivery is not an RCA intake retry and must not enqueue work.
  const deferred = join(dir, notice ? 'notices-deferred' : 'deferred');
  mkdirSync(deferred, { recursive: true });
  const identity = notice ? JSON.stringify(['notice', noticeKey(event), event.repo, event.dag, event.runId]) :
    event?.retry && [event.dag, event.runId, event.retry.kind].join(':');
  const key = identity ? createHash('sha256').update(identity).digest('hex') : randomUUID();
  atomicWrite(join(deferred, `${key}.json`), JSON.stringify({ at: new Date().toISOString(), event: event ?? null, reason, notice }));
  console.error(`workflow-kit RCA gate: deferred incident (${reason})`);
  return suppress(dir, event, { action: 'queue', reason });
}

export function gateDir(dags = process.env.DAGU_DAGS_DIR ||
    join(process.env.DAGU_HOME || join(process.env.HOME ?? '', '.dagu'), 'dags')) {
  return join(dags, '.dag-rca', 'gate');
}

function eventKeys({ repo, causeRepo = repo, cause, issue }) {
  return [text(cause) && causeKey(canonicalRepo(causeRepo), cause),
    hasIssue(issue) && issueKey(canonicalRepo(repo), issue)].filter(Boolean);
}

const hasIssue = issue => Number.isSafeInteger(issue) && issue > 0;
const repoSlug = /^[\w.-]+\/[\w.-]+$/;
const newCounter = () => ({ allRuns: [], cycleRuns: [] });

function noticeKey({ repo, causeRepo = repo, cause, issue, dag, retry }) {
  if (!repoSlug.test(canonicalRepo(repo) ?? '') || !repoSlug.test(canonicalRepo(causeRepo) ?? '') || !text(cause) ||
      (!hasIssue(issue) && !text(dag))) return;
  return JSON.stringify([repo.toLowerCase(), hasIssue(issue) ? issue : null, dag ?? null,
    retry?.kind ?? null, causeRepo.toLowerCase(), cause]);
}

const runKey = event => JSON.stringify(event.runId);

function assess(counters, keys, event, identity) {
  const current = keys.map(key => counters[key] ??= newCounter());
  const active = current.filter(counter => !counter.allRuns.includes(event.runId) || counter.cycleRuns.includes(event.runId));
  for (const counter of active) {
    if (counter.cycleRuns.includes(event.runId)) continue;
    counter.cycleRuns.push(event.runId);
    counter.allRuns.push(event.runId);
  }
  const runs = active.reduce((most, counter) => counter.cycleRuns.length > most.length ? counter.cycleRuns : most, []);
  const notice = counters.notices?.[identity];
  // Legacy counters are usable for counting, never for routing. Do not start
  // another thread when replaying a run an old receipt might already cover.
  const legacy = !notice?.deliveries[runKey(event)] && current.some(counter => counter.pendingRun === event.runId ||
    (counter.notified && counter.updates.includes(event.runId)));
  const reason = operatorReason(event.operatorReason);
  const verified = hasVerifiedOperatorEvidence(reason, event.operatorEvidence);
  const base = { failures: runs.length, runs };
  const queue = reason => ({ action: 'queue', reason, ...base });
  /** @type {{ action: string, reason?: string, failures: number, runs: string[] }} */
  const decision = !active.length ? queue('previous cycle') :
    !identity ? queue('incomplete notice identity') :
    legacy ? queue('unconfirmed legacy notice ownership') :
    notice?.confirmed ? { action: 'already-notified', reason: 'previously notified', ...base } :
    notice && notice.startRun !== event.runId ? queue('notice delivery pending') :
    notice || event.stop || runs.length >= LIMIT || verified ? { action: 'notify', ...base } :
    queue(OPERATOR_REASONS.includes(reason) ? 'unverified operator reason' : 'below limit');
  return { notice, decision };
}

const noticeDelivery = (dir, event) =>
  readCounters(join(dir, 'counters.json')).notices?.[noticeKey(event)]?.deliveries[runKey(event)];
export const noticeRecorded = (dir, event) => noticeDelivery(dir, event)?.done === true;
// Confirmed or ambiguous. Neither may be sent again.
export const noticeAttempted = (dir, event) => Boolean(noticeDelivery(dir, event)?.done || noticeDelivery(dir, event)?.attempted);

/** @returns {{ action: string, reason?: string, failures?: number, runs?: string[] }} */
export function previewNotice(dir, event) {
  try {
    return assess(readCounters(join(dir, 'counters.json')), eventKeys(event), event, noticeKey(event)).decision;
  } catch {
    return { action: 'queue' };
  }
}

/**
 * Record distinct failures in both dimensions. The notification callback runs
 * under the same lock so concurrent incidents cannot both start a thread.
 * An internal record-only call saves the failure without claiming a notice.
 */
export function admit(dir, event, { recordOnly = false, deliver = undefined, packet = undefined, prepare = undefined, observable = false } = {}) {
  const keys = eventKeys(event ?? {});
  if (!text(event?.repo) || !text(event?.runId) || !keys.length) {
    return recordDeferredIncident(dir, event, 'incomplete event');
  }
  return withCounters(dir, path => {
    let counters;
    try {
      counters = readCounters(path);
    } catch (error) {
      return recordDeferredIncident(dir, event, error.message);
    }
    const identity = noticeKey(event);
    const { notice, decision } = assess(counters, keys, event, identity);
    const save = () => atomicWrite(path, JSON.stringify(counters));
    if (recordOnly || decision.action === 'queue') {
      save();
      if (packet && !recordOnly && decision.reason &&
          ['unconfirmed legacy notice ownership', 'notice delivery pending', 'incomplete notice identity'].includes(decision.reason)) {
        return recordDeferredIncident(dir, event, decision.reason, packet);
      }
      return decision.action === 'queue' ? suppress(dir, event, decision) : decision;
    }
    const receipt = notice ?? (counters.notices[identity] = { startRun: event.runId, deliveries: {} });
    const key = runKey(event);
    const delivery = receipt.deliveries[key] ??= { event, packet };
    save();
    if (delivery.attempted && !observable) return suppress(dir, event, { ...decision, action: 'queue', reason: 'notice delivery uncertain' });
    if (!delivery.done) {
      // Persist before crossing the process boundary. Ambiguous outcomes must
      // not cause another start or send. Preflight failures leave it retryable.
      const reserve = (attempted = true) => { delivery.attempted = attempted; save(); };
      const context = { identity, owner: receipt.owner, reserve, packet: delivery.packet };
      // Resolve and validate saved delivery inputs under the lock, before any write to T3.
      prepare?.(context);
      const owner = deliver?.(decision.action, context);
      if (decision.action === 'notify') {
        receipt.owner = owner;
        receipt.confirmed = true;
      }
      receipt.deliveries[key] = { done: true };
      save();
    }
    return decision.action === 'notify' ? decision : suppress(dir, event, decision);
  });
}

export function markFixed(dir, event) {
  return withCounters(dir, path => {
    const counters = readCounters(path);
    const fixed = eventKeys(event).map(key => counters[key] ??= newCounter());
    if (fixed.some(counter => counter.lastFix !== event.runId) && counters.notices) delete counters.notices[noticeKey(event)];
    for (const counter of fixed) {
      if (counter.lastFix === event.runId) continue;
      if (!counter.allRuns.includes(event.runId)) counter.allRuns.push(event.runId);
      Object.assign(counter, { cycleRuns: [], lastFix: event.runId });
      delete counter.notified;
      delete counter.pendingRun;
      delete counter.noticeState;
      delete counter.updates;
    }
    atomicWrite(path, JSON.stringify(counters));
  });
}
