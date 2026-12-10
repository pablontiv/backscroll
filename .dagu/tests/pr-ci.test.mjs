import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { loadLane } from '../vendor/workflow-kit/lib/lane.mjs';
import { checkRollup, requiredChecks } from '../vendor/workflow-kit/lib/pr-ci.mjs';

test('Backscroll requires candidate while allowing skipped push-only checks', () => {
  const root = fileURLToPath(new URL('../..', import.meta.url));
  const lane = loadLane(fileURLToPath(new URL('../lane.env', import.meta.url)), { REPO_ROOT: root });
  const { required } = requiredChecks({ strict: true, checks: [], contexts: ['required-external'] }, [], lane.extra);
  const completed = (name, conclusion) => ({ __typename: 'CheckRun', name, conclusion, status: 'COMPLETED' });
  const external = { __typename: 'StatusContext', context: 'required-external', state: 'SUCCESS' };
  const release = completed('release', 'SKIPPED');
  const check = (...rollup) => checkRollup(rollup, required, lane.acceptSkipped);
  assert.equal(check(completed('candidate', 'SUCCESS'), external, release).ready, true);
  assert.deepEqual(check(external, release).missing.map(item => item.name), ['candidate']);
  assert.equal(check(completed('candidate', 'SKIPPED'), external).failures.length, 1);
  assert.equal(check(completed('candidate', 'SUCCESS'), { ...external, state: 'FAILURE' }).failures.length, 1);
});
