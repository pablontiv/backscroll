import { join } from 'node:path';
import { oid, readBytes, readJson, reservationOwner } from './lane.mjs';
import { evidenceDigest, matchesEvidence } from './review.mjs';
import { identifier, lstat, requireThat } from './runtime.mjs';

export const repairClaimPath = c => join(c.config.state, 'experiment-cli-repair', c.issue);
export const repairClaim = c => c.issue && readJson(repairClaimPath(c));
export const cliCorrection = c => readJson(join(c.runState, 'experiment-continuation.json'))?.repair;
export const repairIssueDigest = issue => evidenceDigest(JSON.stringify([issue.title, issue.body]));

export function defectEvidence(report) {
  const entries = report.match(/^CLI REPAIR: .*$/gm);
  if (entries?.length !== 1 || entries[0].length > 1200) return;
  let defect;
  try { defect = JSON.parse(entries[0].slice('CLI REPAIR: '.length)); } catch { return; }
  const path = value => typeof value === 'string' && value.length <= 240 &&
    value.split('/').every(part => /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(part));
  if (defect && Object.keys(defect).length === 3 && path(defect.source) && path(defect.test) && defect.source !== defect.test &&
    typeof defect.defect === 'string' && /^[^\p{Cc}\p{Cf}]{1,500}$/u.test(defect.defect) && defect.defect.trim()) {
    return { source: defect.source, test: defect.test, defect: defect.defect };
  }
}

// Called by both the publisher and the shared parent. A report or a reviewer
// approval alone grants nothing; the lane's matching after receipt is required.
export function reviewedCorrection(c, state) {
  if (!c.config.experimentCliRepair || !c.config.experimentContinueDelivery || c.dag !== 'experiment' ||
      !['approved', 'published'].includes(state?.phase) || state.verdict !== 'FAIL' || !state.repairConfirmed || !state.recoverAfter ||
      lstat(join(c.runState, 'lost-root.json')) || lstat(join(c.config.experimentState, 'launch-custody', c.issue))) return;
  const launch = readJson(join(c.runState, 'launch-started.json'));
  const cleanup = readJson(join(c.runState, 'cleanup-verified.json'));
  const prepared = readJson(join(c.runState, 'prepared.json'));
  if (launch?.issue !== c.issue || launch.runId !== c.runId || !identifier.test(launch.attempt ?? '') ||
      cleanup?.runId !== c.runId || cleanup.attempt !== launch.attempt || !oid.test(prepared?.base_commit)) return;
  const report = readBytes(join(c.runState, 'report.md'), c.config.reportLimit + 1);
  requireThat(matchesEvidence(report, state.digest), 'Reviewed FAIL report bytes changed');
  const defect = defectEvidence(report.toString('utf8'));
  if (!defect) return;
  return { ...defect, reportDigest: state.digest, base: prepared.base_commit, cleanupAttempt: launch.attempt,
    issueDigest: repairIssueDigest(readJson(join(c.runState, 'issue.json'))),
    reservation: reservationOwner('experiment', c.runId), repo: c.config.repo.toLowerCase(), issue: c.issue, runId: c.runId };
}

export const correctionRunId = repair => `cli-recheck-${evidenceDigest(JSON.stringify(repair)).slice(0, 32)}`;
