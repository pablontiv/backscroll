import { readdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { atomicWrite, directory, EXIT, KitError, locked, lstat, requireThat, run, withTemporaryDaguHome } from './runtime.mjs';
import { context, emit, readBytes, readFile, readJson, writeJson } from './lane.mjs';
import { cleanup, commentOnce, hook, issueClose, notifyRun, prepareRun, pruneRun, reserve, selectRun, stageLaneDag, withRun } from './delivery.mjs';
import { readBlock, stageHandoff } from './attempt.mjs';
import { readReport, unsafeText } from './experiment-report.mjs';
import { deliveryRoutes } from './routing.mjs';
import { checkDecision, evidenceDigest, matchesEvidence } from './review.mjs';

const reasons = new Map([
  ['VERDICT: FAIL evidence', 'Evidence or method does not address the success criterion.'],
  ['VERDICT: FAIL verdict', 'Observations do not support the verdict, or limitations are missing.'],
  ['VERDICT: FAIL privacy', 'The report did not pass public disclosure review.'],
  ['VERDICT: FAIL', 'The independent reviewer rejected the report.'],
]);

export function experiment(args) {
  const c = context(args, 'experiment');
  switch (c.step) {
    case 'prune': return pruneRun(c);
    case 'select': return selectRun(c);
    case 'reserve': return reserve(c);
    case 'prepare': return withRun(c, prepareRun);
    case 'cleanup': return cleanup(c);
    case 'publish':
    case 'notify': {
      // Dagu can retry after its exit handler has removed the checkout and lease.
      // Only sealed publication operations can use the retained run snapshot.
      if (readJson(join(c.runState, 'cleaned.json')) !== true) return withRun(c, advance);
      return locked(join(c.runState, '.run.lock'), () => {
        const issue = readJson(join(c.runState, 'issue.json'));
        const number = String(issue?.number);
        requireThat(Number.isSafeInteger(issue?.number) && issue.number > 0 && (!c.issue || c.issue === number) &&
          issue.url?.toLowerCase() === `https://github.com/${c.config.repo.toLowerCase()}/issues/${number}`,
        'Missing retained experiment issue identity');
        return advance({ ...c, issue: number }, true);
      });
    }
    default: return withRun(c, advance);
  }
}

function advance(c, replay = false) {
  const prepared = readJson(join(c.runState, 'prepared.json'));
  requireThat(prepared || replay, 'Experiment has not been prepared');
  const review = join(c.runState, 'review');
  const runner = join(c.sessions, 'runner');
  directory(review);
  directory(runner);
  const stateFile = join(c.runState, 'experiment.json');
  const reportFile = join(c.runState, 'report.md');
  const state = readJson(stateFile) ?? {};
  const phase = (...allowed) => requireThat(allowed.includes(state.phase), `Experiment cannot ${c.step} from ${state.phase ?? 'prepare'}`);
  function transition(next, updates = {}, output = {}) {
    writeJson(stateFile, { ...state, ...updates, phase: next });
    emit(output);
  }
  function reject(reason, step) {
    return transition('rejected', { reason, step }, { status: 'rejected', verdict: 'exhausted' });
  }
  const artifact = c.values.artifact && resolve(c.values.artifact);
  const response = () => {
    requireThat(artifact, `${c.step} requires --artifact FILE`);
    return readFile(artifact);
  };
  // readReport may append one final LF to a report at the input limit.
  const stagedLimit = c.config.reportLimit + 1;
  const approved = () => {
    const bytes = readBytes(reportFile, stagedLimit);
    requireThat(matchesEvidence(bytes, state.digest), 'Authoritative report bytes changed', EXIT.unavailable);
    return bytes.toString('utf8');
  };
  switch (c.step) {
    case 'render': {
      phase(undefined, 'rendered');
      const models = state.models ?? deliveryRoutes(c.config);
      if (state.phase !== 'rendered') {
        rmSync(join(runner, 'report.md'), { force: true });
        rmSync(join(c.runState, 'harness-block.json'), { force: true });
      }
      const snapshot = readFile(join(c.runState, 'issue.json'));
      const files = { 'issue.json': snapshot };
      stageHandoff(c, prepared.base_commit, runner, 'experiment-runner', 'Run the requested experiment only within lane authorization. Write report.md in the runner session, not the checkout. Start with VERDICT: PASS, FAIL, or INCONCLUSIVE; then Summary:, a blank line, and evidence. Include BINARY EVIDENCE: where the lane requests it. Distinguish a completed measurement that could not discriminate between outcomes from an incomplete run. List each missing input on a Missing prerequisite: line.', files);
      const seal = c.config.experimentLiveHost ? ' Complete the lane-required live checks, including teardown verification, before approving; file review is not a substitute. Include REPORT SHA256: <hex> before your final verdict.' : '';
      stageHandoff(c, prepared.base_commit, review, 'experiment-reviewer', `Independently review the staged report and offline check status. Use flags.txt as a hint, not a verdict; check the whole report for unsafe public disclosure. Reject contradictory evidence, including any Missing prerequisite: list that omits another actual blocker or contradicts the observations. Never run candidate files on the host. Give VERDICT: PASS, VERDICT: FAIL [evidence|verdict|privacy], or a structured BLOCKED verdict.${seal}`, files);
      const child = c.dag === 'experiment' ? stageLaneDag(c, 'experiment') : '';
      const phases = c.dag === 'experiment' ? (c.config.env.EXPERIMENT_PHASES ?? '').split(/\s+/).filter(Boolean) : [];
      requireThat(Boolean(child) === Boolean(phases.length) && new Set(phases).size === phases.length &&
        phases.every(phase => ['before', 'run', 'after'].includes(phase)),
      'Declare EXPERIMENT_SUB_DAG and a space-separated EXPERIMENT_PHASES list together');
      return transition('rendered', { models, liveHost: c.config.experimentLiveHost, laneRunner: phases.includes('run') }, {
        child, phases: phases.join(','), runner_dir: runner, review_dir: review, reviewer_session: join(c.sessions, 'reviewer'),
        runner_model: models.impl_model, reviewer_model: models.qa_model });
    }
    case 'check-report': {
      phase('rendered', 'staged', 'rejected');
      if (state.phase === 'staged') return emit({ status: 'ready' });
      if (state.phase === 'rejected') return emit({ status: 'rejected', verdict: 'exhausted' });
      if (!state.laneRunner) {
        response();
        const block = readBlock(c, 'run_experiment', artifact);
        if (block) return reject(block.summary, block.step);
      }
      let report;
      try { report = readReport(join(runner, 'report.md'), c.config.reportLimit); }
      catch (error) {
        if (error instanceof KitError && error.status === EXIT.reject) return reject(error.message, 'report schema');
        throw error;
      }
      atomicWrite(reportFile, report);
      atomicWrite(join(review, 'report.md'), report);
      atomicWrite(join(review, 'flags.txt'), `${unsafeText(report) ?? 'none'}\n`);
      return transition('staged', { digest: evidenceDigest(report), verdict: report.split('\n')[0].slice('VERDICT: '.length) }, { status: 'ready' });
    }
    case 'offline': {
      phase('staged', 'offline_checked');
      if (state.phase === 'offline_checked') return emit({ status: state.offline });
      directory(c.path);
      let status = 'skipped';
      let log = '';
      if (lstat(join(c.config.lanePath, 'hooks', 'experiment.sh'))) {
        const result = hook(c, 'experiment', { sandbox: c.config.sandbox === 'sbx', temporaryDaguHome: true });
        requireThat([0, EXIT.reject].includes(result.status), 'Experiment offline hook failed to run', result.status);
        status = result.status === 0 ? 'passed' : 'failed';
        log = result.log;
      } else if (!c.config.experimentLiveHost) {
        const dir = join(c.path, '.dagu');
        const dags = lstat(dir) ? readdirSync(dir).sort().filter(file => /^[^.].*\.ya?ml$/.test(file) && !/\.test\.ya?ml$/.test(file)) : [];
        status = 'passed';
        withTemporaryDaguHome(env => {
          for (const dag of dags) {
            const result = run('dagu', ['validate', `.dagu/${dag}`], { cwd: c.path, env, stdio: ['ignore', 'pipe', 'pipe'] });
            requireThat(![EXIT.unavailable, 126, 127].includes(result.status), 'Could not run experiment Dagu validation', EXIT.unavailable);
            if (result.status !== 0) status = 'failed';
            log += `${result.stdout}${result.stderr}`;
          }
        });
      }
      atomicWrite(join(c.runState, 'offline.log'), log);
      atomicWrite(join(review, 'offline.txt'), `${status}\n`);
      atomicWrite(join(review, 'report.md'), approved());
      return transition('offline_checked', { offline: status }, { status });
    }
    case 'decide': {
      phase('offline_checked', 'rejected', 'approved', 'published');
      if (state.phase === 'rejected') return emit({ verdict: 'exhausted' });
      if (state.phase !== 'offline_checked') return emit({ verdict: state.verdict });
      const output = response();
      const block = readBlock(c, 'review_report', artifact);
      if (block) return reject(block.summary, block.step);
      const live = state.liveHost || c.config.experimentLiveHost;
      const { decision, problem } = checkDecision(output, { marker: 'VERDICT:', accepted: ['VERDICT: PASS'],
        exact: !live, seal: live ? `REPORT SHA256: ${state.digest}` : undefined });
      if (problem === 'seal') return reject('Manual live-host review did not seal the exact staged report bytes.', 'independent review');
      if (problem) return reject(decision === 'VERDICT: PASS' ? 'Reviewer did not return a single approval line.' :
        reasons.get(decision) ?? 'Reviewer did not return an accepted verdict line.', 'independent review');
      requireThat(matchesEvidence(readBytes(join(review, 'report.md'), stagedLimit), state.digest),
        'Staged report changed during review', EXIT.unavailable);
      const report = approved();
      if (state.verdict === 'INCONCLUSIVE' && /^\s*Missing prerequisite:/im.test(report)) {
        return reject('The INCONCLUSIVE report identifies missing prerequisites.', 'inconclusive');
      }
      return transition('approved', {}, { verdict: state.verdict });
    }
    case 'publish': {
      phase('approved', 'published');
      if (state.phase === 'published') return emit({ verdict: state.verdict });
      requireThat(['PASS', 'FAIL', 'INCONCLUSIVE'].includes(state.verdict), 'Invalid approved experiment verdict');
      const report = approved();
      // An approved report may contain fences; keep all report bytes literal.
      let fenceLength = 4;
      for (const [backticks] of report.matchAll(/`+/g)) fenceLength = Math.max(fenceLength, backticks.length + 1);
      const fence = '`'.repeat(fenceLength);
      commentOnce(c, 'experiment', `Experiment verdict: **${state.verdict}**\n\n${fence}text\n${report}${fence}`);
      issueClose(c);
      return transition('published', {}, { verdict: state.verdict });
    }
    case 'notify': {
      phase('published');
      if (state.verdict !== 'PASS' || state.notified) return;
      const summary = approved().split('\n')[1];
      notifyRun(c, 'experiment PASS', `Experiment verdict: PASS\n${summary}\nhttps://github.com/${c.config.repo}/issues/${c.issue}\nOperator decision: whether to file an implementation issue.\n`,
        false, { purpose: 'experiment-decision', required: true });
      return transition('published', { notified: true }, { notified: true });
    }
    default: throw new KitError(EXIT.usage, 'Unknown experiment operation');
  }
}
