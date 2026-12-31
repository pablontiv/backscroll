import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { isDeepStrictEqual as equal } from 'node:util';
import { oid, readJson } from './lane.mjs';
import { identifier } from './runtime.mjs';

// This adapter reads Headroom's existing private journal format. It does not
// run the simulator, query Apple, or grant trust to links in the GitHub rollup.
const repo = 'pablontiv/headroom';
const route = 'headroom-xcode-cloud';
const appPath = 'https://appstoreconnect.apple.com/teams/cb7d6205-1675-4e31-a8c3-539f5de60b54/apps/6825376562/ci/builds';
const planName = 'CloudNamedSimulator';
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const digest = /^[0-9a-f]{64}$/;
const testName = /^ActivitiesUITests\/\w+\/test\w+$/;
const id = value => Number.isSafeInteger(value) && value > 0;
const sorted = value => Array.isArray(value) ? value.map(sorted) : value && typeof value === 'object' ?
  Object.fromEntries(Object.keys(value).sort().map(key => [key, sorted(value[key])])) : value;

export function simulatorProof(c, candidate, base, attempt) {
  if (c.config.repo !== repo || typeof attempt !== 'string' || !identifier.test(attempt)) return;
  try {
    const receipt = readJson(join(c.runState, 'attempts', attempt, 'ios-simulator.json'));
    const { request, report } = receipt ?? {};
    if (receipt?.route !== route || receipt.missing || receipt.verdict?.complete !== true || receipt.verdict.passed !== true ||
        !equal(receipt.verdict.gaps, []) ||
        request?.version !== 1 || request.repo !== repo || !id(request.issue) || String(request.issue) !== String(c.issue) ||
        request.attempt !== attempt || request.base !== base || request.candidate !== candidate ||
        !Array.isArray(request.plan) || !request.plan.length || report?.kind !== 'ios-simulator' || report.route !== route ||
        !equal(report.request, request) || !Array.isArray(report.results)) return;
    const rows = new Map();
    const key = row => JSON.stringify([row.criterion, row.role, row.test]);
    for (const row of report.results) {
      if (!row || rows.has(key(row))) return;
      rows.set(key(row), row);
    }
    const criteria = new Set(), candidateRows = new Map();
    for (const { criterion, checks } of request.plan) {
      if (!id(criterion) || criteria.has(criterion) || !Array.isArray(checks)) return;
      criteria.add(criterion);
      const roles = new Set();
      for (const { role, revision, expected, tests } of checks) {
        if (roles.has(role) || !(role === 'candidate' ? revision === candidate && expected === 'passed' :
          role === 'baseline' && oid.test(revision) && revision !== candidate && ['passed', 'assertion-failed', 'executed'].includes(expected)) ||
          !Array.isArray(tests) || !tests.length || new Set(tests).size !== tests.length) return;
        roles.add(role);
        for (const test of tests) {
          const k = key({ criterion, role, test });
          const row = rows.get(k);
          if (!testName.test(test) || row?.revision !== revision || row.executed !== true ||
              !Number.isFinite(row.durationSeconds) || row.durationSeconds < 0 ||
              !(expected === 'executed' ? ['passed', 'assertion-failed'].includes(row.outcome) : row.outcome === expected)) return;
          rows.delete(k);
          if (role !== 'candidate') continue;
          const { criterion: _, revision: __, role: ___, ...result } = row;
          if (candidateRows.has(test) && !equal(candidateRows.get(test), result)) return;
          candidateRows.set(test, result);
        }
      }
      if (!roles.has('candidate')) return;
    }
    if (rows.size || !candidateRows.size) return;

    // Same request key as the adapter; no scanning or cross-attempt recovery.
    const journalKey = createHash('sha256').update(JSON.stringify(sorted(request))).digest('hex');
    const journal = readJson(join(c.state, 'ios-simulator', 'attempts', journalKey, 'journal.json'));
    if (!equal(journal?.request, request) || journal.superseded || !Array.isArray(journal.jobs)) return;
    const jobs = journal.jobs.filter(job => job.revision === candidate);
    if (jobs.length !== 1) return;
    const [job] = jobs;
    const { run, actions, workflow } = job.receipt ?? {};
    const action = actions?.[0];
    const singleSpec = workflow?.attributes?.actions;
    const workflowName = `Headroom named simulator ${job.nonce}`;
    const actionName = `${planName} - iOS`;
    const aggregate = `Activities | ${workflowName}`;
    const complete = row => row?.attributes?.executionProgress === 'COMPLETE' && row.attributes.completionStatus === 'SUCCEEDED';
    if (job.terminal !== true || job.cleaned !== true || job.changedCommit || job.evidenceError || !job.submitted ||
        !/^[0-9a-f]{32}$/.test(job.nonce) || !digest.test(job.planDigest) ||
        workflow?.type !== 'ciWorkflows' || !uuid.test(workflow.id) || job.workflow?.id !== workflow.id ||
        workflow.attributes?.name !== workflowName || job.workflow.attributes?.name !== workflowName ||
        workflow.attributes.description !== `Headroom simulator ${job.nonce} ${candidate} ${job.planDigest}` ||
        job.workflow.attributes.description !== workflow.attributes.description ||
        !equal(singleSpec, job.workflow.attributes.actions) ||
        singleSpec?.length !== 1 || singleSpec[0].name !== actionName || singleSpec[0].actionType !== 'TEST' ||
        singleSpec[0].destination !== 'ANY_IOS_SIMULATOR' || singleSpec[0].testConfiguration?.kind !== 'SPECIFIC_TEST_PLANS' ||
        singleSpec[0].testConfiguration.testPlanName !== planName ||
        run?.type !== 'ciBuildRuns' || !uuid.test(run.id) || job.runId !== run.id || !complete(run) ||
        run.attributes.sourceCommit?.commitSha !== candidate || run.attributes.startReason !== 'MANUAL' ||
        run.relationships?.workflow?.data?.id !== workflow.id || !uuid.test(job.reference) ||
        run.relationships?.sourceBranchOrTag?.data?.id !== job.reference ||
        !Array.isArray(actions) || actions.length !== 1 || action?.type !== 'ciBuildActions' || !uuid.test(action.id) ||
        action.attributes?.actionType !== 'TEST' || action.attributes.name !== actionName || !complete(action) ||
        !equal(job.tests, [...candidateRows.keys()].sort()) || !Array.isArray(job.results) ||
        job.results.length !== candidateRows.size || new Set(job.results.map(row => row.test)).size !== candidateRows.size ||
        !job.results.every(row => equal(row, candidateRows.get(row.test)) &&
          equal(row.evidence, { run: run.id, action: action.id, planDigest: job.planDigest }))) return;
    const buildUrl = `${appPath}/${run.id}`;
    return { name: `${aggregate} | ${actionName}`, aggregate, buildUrl, actionUrl: `${buildUrl}/action/${action.id}`,
      run: run.id, action: action.id, workflow: workflow.id, planDigest: job.planDigest };
  } catch { /* Missing or malformed private evidence is not permission to merge. */ }
}

export function staleSimulatorChecks(proof, candidate, entries, runs, statuses, required, statusContexts) {
  if (!proof || required.some(({ name }) => name === proof.name)) return;
  const isAction = entry => entry?.__typename === 'CheckRun' && entry.name === proof.name;
  if (!entries.some(isAction) || !entries.every(entry => {
    if (isAction(entry)) return entry.status === 'IN_PROGRESS' && [null, undefined, ''].includes(entry.conclusion);
    if (entry?.__typename === 'CheckRun') return entry.status === 'COMPLETED' && entry.conclusion === 'SUCCESS';
    return entry?.__typename === 'StatusContext' && entry.state === 'SUCCESS';
  })) return;
  const stale = runs.filter(run => run.name === proof.name || run.details_url === proof.actionUrl);
  if (runs.some(run => run.name === proof.aggregate || run.details_url === proof.buildUrl) ||
      statuses.some(status => status.context === proof.name || status.target_url === proof.actionUrl) ||
      !stale.length || !stale.every(run => run.name === proof.name && run.details_url === proof.actionUrl &&
      run.status === 'in_progress' && run.conclusion === null && run.app?.id === 117084 && run.app.slug === 'xcode-cloud' &&
      run.app.owner?.id === 10639145 && run.app.owner.login === 'apple' && uuid.test(run.external_id) &&
      run.external_id === stale[0].external_id && id(run.check_suite?.id) && run.check_suite.id === stale[0].check_suite.id)) return;
  const aggregate = statuses.filter(status => status.context === proof.aggregate || status.target_url === proof.buildUrl);
  if (aggregate.length !== 1 || aggregate[0].context !== proof.aggregate || aggregate[0].target_url !== proof.buildUrl ||
      aggregate[0].state !== 'success') return;
  if (!runs.every(run => id(run.id) && run.head_sha === candidate && (stale.includes(run) ||
      (run.status === 'completed' && run.conclusion === 'success'))) || new Set(runs.map(run => run.id)).size !== runs.length ||
      !statuses.every(status => id(status.id) && status.state === 'success') ||
      new Set(statuses.map(status => status.context)).size !== statuses.length) return;
  // gh's PR rollup may collapse duplicate records. Compare both views by
  // type, exact name, URL and result, but verify all REST records first.
  const check = (name, url, state, conclusion) => JSON.stringify(['CheckRun', name, url || '', state, conclusion || '']);
  const status = (name, url, state) => JSON.stringify(['StatusContext', name, url || '', state]);
  const exact = new Set([...runs.map(row => check(row.name, row.details_url, row.status.toUpperCase(), row.conclusion?.toUpperCase())),
    ...statuses.map(row => status(row.context, row.target_url, row.state.toUpperCase()))]);
  const rollup = new Set(entries.map(row => row.__typename === 'CheckRun' ? check(row.name, row.detailsUrl, row.status, row.conclusion) :
    status(row.context, row.targetUrl, row.state)));
  if (exact.size !== rollup.size || [...exact].some(row => !rollup.has(row))) return;
  for (const { name, app } of required) {
    const matchingRuns = runs.filter(run => run.name === name);
    const hasStatus = statuses.some(row => row.context === name);
    // The combined status API doesn't attest to a Commit Status's app ID.
    if (app ? hasStatus || !matchingRuns.length || matchingRuns.some(run => run.app?.id !== app) :
      !hasStatus && (statusContexts.includes(name) || !matchingRuns.length)) return;
  }
  return { checkRuns: stale.map(run => run.id).sort((a, b) => a - b), aggregateStatus: aggregate[0].id };
}
