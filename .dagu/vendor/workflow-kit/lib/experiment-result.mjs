// Shared wire records for the opt-in live review phase. The lane owns the
// incident journal and all host effects; the kit binds their receipts to one launch.
import { join } from 'node:path';
import { oid, readBytes, readJson } from './lane.mjs';
import { evidenceDigest, matchesEvidence } from './review.mjs';
import { identifier, lstat, requireThat } from './runtime.mjs';

export const recoveryDispositions = ['wait', 'retry', 'escalated'];
const sha256 = /^[a-f0-9]{64}$/;
export const cleanupEvidencePath = c => join(c.runState, 'cleanup-evidence');
export const cleanupEvidence = c => readBytes(cleanupEvidencePath(c), 65536);
export const liveReviewPath = c => join(c.runState, 'review', 'live-proof.json');

export function laneResult(c) {
  const launch = readJson(join(c.runState, 'launch-started.json'));
  const result = readJson(join(c.runState, 'cleanup-verified.json'));
  if (!launch?.laneReview || launch.runId !== c.runId || launch.issue !== c.issue || !identifier.test(launch.attempt ?? '') ||
      result?.runId !== c.runId || result.attempt !== launch.attempt) return;
  if (result.disposition === 'refused') {
    if (!lstat(join(c.runState, 'run-admitted.json'))) return result;
    return;
  }
  if (!['terminal', ...recoveryDispositions].includes(result.disposition) || !sha256.test(result.cleanupDigest) ||
      !lstat(cleanupEvidencePath(c)) || !matchesEvidence(cleanupEvidence(c), result.cleanupDigest)) return;
  if (result.disposition === 'terminal' && (!oid.test(result.revision) ||
      readJson(join(c.runState, 'measured-revision.json'))?.revision !== result.revision)) return;
  return result;
}

export function liveEvidence(c, state) {
  const result = laneResult(c);
  requireThat(result?.disposition === 'terminal' && sha256.test(state.digest), 'Missing matching terminal live result');
  for (const path of ['report.md', 'review/report.md']) {
    requireThat(matchesEvidence(readBytes(join(c.runState, path), c.config.reportLimit + 1), state.digest), 'Live report bytes changed');
  }
  const proof = { runId: c.runId, issue: c.issue, attempt: result.attempt, revision: result.revision,
    reportDigest: state.digest, cleanupDigest: result.cleanupDigest };
  return { ...proof, seal: evidenceDigest(JSON.stringify(proof)) };
}

export function approvedLiveEvidence(c, state) {
  if (!state?.laneReview) return;
  const proof = liveEvidence(c, state);
  requireThat(state.liveSeal === proof.seal && JSON.stringify(readJson(liveReviewPath(c))) === JSON.stringify(proof),
    'Approved live evidence changed');
  return proof;
}
