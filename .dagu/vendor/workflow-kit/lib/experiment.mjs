import { readdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { atomicWrite, directory, EXIT, identifier, KitError, locked, lstat, requireThat, run, withTemporaryDaguHome } from './runtime.mjs';
import { context, emit, readBytes, readFile, readJson, writeJson } from './lane.mjs';
import { cleanup, commentOnce, git, hook, issueClose, launchCustody, notifyRun, prepareRun, pruneRun, requireReservedUpgrade, reserve, selectRun, stageLaneDag, withRun } from './delivery.mjs';
import { readBlock, stageHandoff } from './attempt.mjs';
import { readReport, unsafeText } from './experiment-report.mjs';
import { deliveryRoutes } from './routing.mjs';
import { experimentOwner, sameExperimentOwner } from './experiment-owner.mjs';
import { checkDecision, evidenceDigest, matchesEvidence } from './review.mjs';
import { defectEvidence, repairClaim, reviewedCorrection } from './experiment-repair.mjs';
import { approvedLiveEvidence, cleanupEvidence, laneResult, liveEvidence, liveReviewPath, recoveryDispositions } from './experiment-result.mjs';

const reasons = new Map([
  ['VERDICT: FAIL evidence', 'Evidence or method does not address the success criterion.'],
  ['VERDICT: FAIL verdict', 'Observations do not support the verdict, or limitations are missing.'],
  ['VERDICT: FAIL privacy', 'The report did not pass public disclosure review.'],
  ['VERDICT: FAIL', 'The independent reviewer rejected the report.'],
]);

export function experiment(args) {
  const c = context(args, 'experiment');
  switch (c.step) {
    case 'prune':
      if (c.dag === 'experiment' && !c.config.experimentPruneState) {
        console.log('Skipping shared experiment state pruning per lane policy');
        return;
      }
      return pruneRun(c);
    case 'select': return selectRun(c);
    case 'reserve': return reserve(c);
    case 'prepare': return withRun(c, prepareRun);
    case 'cleanup': return cleanup(c);
    case 'after-plan':
      if (!c.issue || readJson(launchCustody(c))?.runId !== c.runId) {
        return emit({ child: '', mode: '', evaluation_exit: '', worktree: '', runner_dir: '' });
      }
      return withRun(c, advance);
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
  function reject(reason, step, kind = undefined) {
    return transition('rejected', { reason, step, kind }, { status: 'rejected', verdict: 'exhausted' });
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
  const resultFile = join(c.runState, 'cleanup-verified.json');
  const admitted = join(c.runState, 'run-admitted.json');
  const revisionFile = join(c.runState, 'measured-revision.json');
  const unchangedRevision = proof => git(c.path, ['rev-parse', 'HEAD']).trim() === proof.revision;
  function currentCustody() {
    const custody = readJson(launchCustody(c));
    requireThat(custody?.runId === c.runId && custody.issue === c.issue && custody.child === state.child && state.recoverAfter,
      'Experiment does not own launch custody', EXIT.unavailable);
    return custody;
  }
  function recordResult(result) {
    const previous = readJson(resultFile);
    requireThat(!previous || JSON.stringify(previous) === JSON.stringify(result), 'Conflicting lane result');
    if (!previous) writeJson(resultFile, result);
  }
  switch (c.step) {
    case 'launch': {
      if (!state.recoverAfter && !c.config.env.EXPERIMENT_CLASSIFIER) return;
      phase('rendered');
      const custody = launchCustody(c);
      requireThat(!lstat(custody) && !lstat(join(c.runState, 'launch-started.json')),
        'Experiment already launched; only after recovery may run', EXIT.reject);
      if (c.config.env.EXPERIMENT_CLASSIFIER) requireReservedUpgrade(c, true);
      if (!state.recoverAfter) return;
      directory(join(c.config.experimentState, 'launch-custody'), { create: true });
      const attempt = process.env.PARENT_ATTEMPT;
      requireThat(identifier.test(attempt ?? ''), 'Missing parent experiment attempt identity');
      const launch = { runId: c.runId, issue: c.issue, attempt, child: state.child, owner: experimentOwner(),
        ...(state.laneReview && { laneReview: true }) };
      // Neither before nor run may execute until both records exist. The
      // run-local marker survives release of issue custody.
      writeJson(join(c.runState, 'launch-started.json'), launch);
      writeJson(custody, launch);
      return;
    }
    case 'refuse': {
      const custody = currentCustody();
      requireThat(state.laneReview && custody.evaluationExit === undefined && !lstat(admitted), 'Refusal must precede live execution');
      return recordResult({ runId: c.runId, attempt: custody.attempt, disposition: 'refused' });
    }
    case 'admit-run': {
      if (!state.laneReview) return emit({ mode: 'run' });
      const custody = currentCustody();
      requireThat(custody.evaluationExit === undefined && !lstat(admitted), 'Live experiment already entered');
      if (laneResult(c)?.disposition === 'refused') return emit({ mode: 'refused' });
      requireThat(!lstat(resultFile), 'Unexpected lane result before live execution');
      writeJson(admitted, { attempt: custody.attempt });
      return emit({ mode: 'run' });
    }
    case 'capture-revision': {
      const custody = currentCustody();
      requireThat(state.laneReview && readJson(admitted)?.attempt === custody.attempt && custody.evaluationExit === undefined &&
        !lstat(revisionFile), 'Cannot capture another live revision');
      return writeJson(revisionFile, { revision: git(c.path, ['rev-parse', 'HEAD']).trim() });
    }
    case 'after-plan':
    case 'after-finish':
    case 'record-cleanup': {
      const path = launchCustody(c);
      const custody = currentCustody();
      if (c.step === 'record-cleanup') {
        requireThat(custody.evaluationExit !== undefined, 'Cleanup must be verified in the after phase');
        const result = { runId: c.runId, attempt: custody.attempt };
        if (!state.laneReview) return writeJson(resultFile, result);
        const disposition = c.values.disposition;
        const revision = disposition === 'terminal' ? readJson(revisionFile)?.revision : undefined;
        requireThat(recoveryDispositions.includes(disposition) || disposition === 'terminal' && custody.evaluationExit === '0' &&
          !custody.recoveryStarted && revision, 'A failed or interrupted live run requires a lane recovery disposition');
        const evidence = cleanupEvidence(c);
        requireThat(evidence.length > 0, 'Missing lane cleanup evidence');
        return recordResult({ ...result, disposition, ...(revision && { revision }), cleanupDigest: evidenceDigest(evidence) });
      }
      const receipt = state.laneReview ? laneResult(c) : readJson(resultFile);
      const verified = receipt?.runId === c.runId && receipt.attempt === custody.attempt;
      if (c.step === 'after-finish') {
        requireThat(verified, 'Experiment after did not verify cleanup', EXIT.reject);
        rmSync(path);
        return;
      }
      const lost = c.values.stage === 'lost-root';
      const claim = readJson(join(c.runState, 'lost-root.json'));
      requireThat(lost ? claim?.attempt === custody.attempt :
        !claim && (!custody.owner || sameExperimentOwner(custody.owner)),
      'Experiment after belongs to a different root', EXIT.unavailable);
      const recovery = lost || c.values.stage === 'recovery';
      const mode = verified || custody.recoveryStarted ? '' : custody.evaluationExit === undefined ? 'start' : 'resume';
      if (mode) {
        const evaluationExit = state.laneReview && recovery ? '1' :
          custody.evaluationExit ?? (/^\d+$/.test(c.values['evaluation-exit'] ?? '') ? c.values['evaluation-exit'] : '1');
        writeJson(path, { ...custody, evaluationExit, recoveryStarted: recovery });
        custody.evaluationExit = evaluationExit;
      }
      return emit({ child: custody.child, mode, evaluation_exit: custody.evaluationExit ?? '1', worktree: c.path, runner_dir: runner });
    }
    case 'render': {
      phase(undefined, 'rendered');
      const models = state.models ?? deliveryRoutes(c.config);
      if (state.phase !== 'rendered') {
        rmSync(join(runner, 'report.md'), { force: true });
        rmSync(join(c.runState, 'harness-block.json'), { force: true });
      }
      const snapshot = readFile(join(c.runState, 'issue.json'));
      const files = { 'issue.json': snapshot };
      const repair = c.dag === 'experiment' && c.config.experimentCliRepair;
      const repairOffer = repair ? ' On a FAIL with a confirmed in-scope CLI defect, the lane may add one CLI REPAIR: {"defect":"observed defect","source":"path/to/cli","test":"path/to/regression-test"} line to the report. Explain the reproduction in the report; do not propose host work.' : '';
      stageHandoff(c, prepared.base_commit, runner, 'experiment-runner', 'Run the requested experiment only within lane authorization. Write report.md in the runner session, not the checkout. Start with VERDICT: PASS, FAIL, or INCONCLUSIVE; then Summary:, a blank line, and evidence. Include BINARY EVIDENCE: where the lane requests it. Record verified cleanup and any outstanding cleanup with its owner and next action. Distinguish a completed measurement that could not discriminate between outcomes from an incomplete run. List each missing input on a Missing prerequisite: line.' + repairOffer, files);
      const seal = c.config.experimentLiveHost ? ' Complete the lane-required live checks, including teardown verification, before approving; file review is not a substitute. Include REPORT SHA256: <hex> before your final verdict.' : '';
      const liveReview = c.config.env.EXPERIMENT_PHASES?.split(/\s+/).includes('review') ?
        ' Verify the measured revision and cleanup in live-proof.json, add REVIEW SHA256: <seal> after REPORT SHA256, and write the decision to decision.txt.' : '';
      const confirm = repair ? ' When approving a FAIL report, independently confirm the reproduction, CLI root cause and exact source/test scope against the issue and the lane role. Only if all are supported, put CLI REPAIR SHA256: <sha256 of the staged report> immediately before the final verdict (after any REPORT SHA256 line). Otherwise approve without the CLI seal or reject the report as usual.' : '';
      stageHandoff(c, prepared.base_commit, review, 'experiment-reviewer', `Independently review the staged report and offline check status. Use flags.txt as a hint, not a verdict; check the whole report for unsafe public disclosure. Reject contradictory evidence, including any Missing prerequisite: list that omits another actual blocker or contradicts the observations. Keep staged evidence unchanged. Use your Pi scratch directory ($TMPDIR) for local temporary files. Repeat checks as needed within authorized disposable resources; do not change authoritative or live state. Verify cleanup evidence and ensure outstanding cleanup is reported, not silently treated as complete. Temporary effects alone are not a reason to reject. Give VERDICT: PASS, VERDICT: FAIL [evidence|verdict|privacy], or a structured BLOCKED verdict.${seal}${liveReview}${confirm}`, files);
      const child = c.dag === 'experiment' ? stageLaneDag(c, 'experiment') : '';
      const phases = c.dag === 'experiment' ? (c.config.env.EXPERIMENT_PHASES ?? '').split(/\s+/).filter(Boolean) : [];
      requireThat(Boolean(child) === Boolean(phases.length) && new Set(phases).size === phases.length &&
        phases.every(phase => ['before', 'run', 'after', 'review'].includes(phase)),
      'Declare EXPERIMENT_SUB_DAG and a space-separated EXPERIMENT_PHASES list together');
      const recoverAfter = c.dag === 'experiment' && (c.config.experimentRecoverAfter ||
        (c.config.experimentContinueDelivery && phases.includes('after')));
      requireThat(!recoverAfter || phases.includes('after'), 'Experiment after recovery requires an after phase');
      requireThat(!repair || (c.config.experimentContinueDelivery && recoverAfter),
        'EXPERIMENT_CLI_REPAIR requires experiment continuation and a recoverable after phase');
      if (c.dag === 'experiment' && c.config.experimentContinueDelivery) {
        requireThat(!c.config.deliverIntegrated, 'Experiment continuation requires shared delivery issue closure');
        requireThat(!c.config.experimentLiveHost || recoverAfter, 'Live-host continuation requires a recoverable after phase');
      }
      const laneReview = phases.includes('review');
      requireThat(!laneReview || (c.config.experimentLiveHost && recoverAfter && phases.includes('before') && phases.includes('run')),
        'Lane review requires live host and before, run and recoverable after phases');
      return transition('rendered', { models, child, recoverAfter, liveHost: c.config.experimentLiveHost, laneRunner: phases.includes('run'), laneReview }, {
        child, phases: phases.join(','), recover_after: String(recoverAfter), runner_dir: runner, review_dir: review, reviewer_session: join(c.sessions, 'reviewer'),
        runner_model: models.impl_model, reviewer_model: models.qa_model,
        models_offline: String(c.config.experimentModelsOffline) });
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
        if (error instanceof KitError && error.status === EXIT.reject) return reject(error.message, 'report schema', 'privacy-block');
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
    case 'review-plan': {
      requireThat(state.laneReview && !lstat(launchCustody(c)), 'Live review requires finalized lane cleanup');
      const result = laneResult(c);
      requireThat(result, 'Missing verified lane result');
      return emit({ mode: result.disposition === 'terminal' ? 'review' : 'settled' });
    }
    case 'stage-live-review': {
      phase('offline_checked');
      requireThat(state.laneReview && !lstat(launchCustody(c)), 'Live review requires finalized lane cleanup');
      const proof = liveEvidence(c, state);
      requireThat(unchangedRevision(proof), 'Measured revision changed before live review');
      return writeJson(liveReviewPath(c), proof);
    }
    case 'decide': {
      phase('offline_checked', 'rejected', 'approved', 'published');
      if (state.phase === 'rejected') return emit({ verdict: 'exhausted' });
      if (state.phase !== 'offline_checked') return emit({ verdict: state.verdict });
      if (state.laneReview && (!artifact || !lstat(artifact))) return reject('The lane reviewer did not return a decision.', 'independent review');
      const output = response();
      const block = state.laneReview ? undefined : readBlock(c, 'review_report', artifact);
      if (block) return reject(block.summary, block.step);
      const live = state.liveHost || c.config.experimentLiveHost;
      const lines = output.trimEnd().split(/\r?\n/);
      const confirmations = lines.filter(line => /^\s*CLI REPAIR SHA256:/i.test(line));
      const repairConfirmed = c.dag === 'experiment' && c.config.experimentCliRepair && state.verdict === 'FAIL' &&
        confirmations.length === 1 && lines.at(-2) === `CLI REPAIR SHA256: ${state.digest}` && Boolean(defectEvidence(approved()));
      if (repairConfirmed) lines.splice(-2, 1);
      const { decision, problem } = checkDecision(repairConfirmed ? lines.join('\n') : output, { marker: 'VERDICT:', accepted: ['VERDICT: PASS'],
        exact: !live, seal: live ? `REPORT SHA256: ${state.digest}` : undefined });
      if (problem === 'seal') return reject('Manual live-host review did not seal the exact staged report bytes.', 'independent review');
      if (problem) return reject(decision === 'VERDICT: PASS' ? 'Reviewer did not return a single approval line.' :
        reasons.get(decision) ?? 'Reviewer did not return an accepted verdict line.', 'independent review',
        decision === 'VERDICT: FAIL privacy' ? 'privacy-block' : undefined);
      const stagedReport = join(review, 'report.md');
      const unchanged = lstat(stagedReport) && matchesEvidence(readBytes(stagedReport, stagedLimit), state.digest);
      if (state.laneReview && !unchanged) return reject('The staged report changed during live review.', 'independent review');
      requireThat(unchanged, 'Staged report changed during review', EXIT.unavailable);
      const report = approved();
      let liveSeal;
      if (state.laneReview) {
        const proof = liveEvidence(c, state);
        const seals = lines.filter(line => /^\s*REVIEW SHA256:/i.test(line));
        if (!unchangedRevision(proof) || JSON.stringify(readJson(liveReviewPath(c))) !== JSON.stringify(proof) ||
          seals.length !== 1 || seals[0] !== `REVIEW SHA256: ${proof.seal}`) {
          return reject('Live review did not bind the measured revision and verified cleanup to the staged report.', 'independent review');
        }
        liveSeal = proof.seal;
      }
      if (!state.laneReview && state.verdict === 'INCONCLUSIVE' && /^\s*Missing prerequisite:/im.test(report)) {
        return reject('The INCONCLUSIVE report identifies missing prerequisites.', 'inconclusive');
      }
      return transition('approved', { ...(repairConfirmed && { repairConfirmed }), ...(liveSeal && { liveSeal }) }, { verdict: state.verdict });
    }
    case 'publish': {
      if (state.laneReview && state.phase === 'rejected') {
        requireThat(laneResult(c)?.disposition === 'terminal' && !lstat(launchCustody(c)), 'Live rejection requires finalized lane cleanup');
        commentOnce(c, 'experiment', 'The independent review rejected this experiment report. No findings were published and no delivery was authorized.');
        return emit({ deliver: false, repair: false });
      }
      phase('approved', 'published');
      requireThat(!lstat(join(c.runState, 'lost-root.json')), 'An abandoned experiment is cleanup-only', EXIT.unavailable);
      const continuation = c.dag === 'experiment' && c.config.experimentContinueDelivery;
      const deliver = continuation && state.verdict === 'PASS';
      const proof = approvedLiveEvidence(c, state);
      requireThat(!proof || replay || unchangedRevision(proof), 'Measured revision changed after live review');
      if (state.phase === 'published') return emit({ verdict: state.verdict, deliver, repair: state.repairRequested === true });
      requireThat(!state.recoverAfter || (readJson(join(c.runState, 'cleanup-verified.json'))?.runId === c.runId &&
        !lstat(launchCustody(c))), 'Experiment cleanup has not been verified');
      requireThat(['PASS', 'FAIL', 'INCONCLUSIVE'].includes(state.verdict), 'Invalid approved experiment verdict');
      const report = approved();
      // An approved report may contain fences; keep all report bytes literal.
      let fenceLength = 4;
      for (const [backticks] of report.matchAll(/`+/g)) fenceLength = Math.max(fenceLength, backticks.length + 1);
      const fence = '`'.repeat(fenceLength);
      commentOnce(c, 'experiment', `Experiment verdict: **${state.verdict}**\n\n${fence}text\n${report}${fence}`);
      if (!continuation && (!state.laneReview || state.verdict === 'PASS')) issueClose(c);
      const existing = c.config.experimentCliRepair && repairClaim(c);
      const repair = !existing && Boolean(reviewedCorrection(c, state));
      return transition('published', repair ? { repairRequested: true } : {}, { verdict: state.verdict, deliver, repair });
    }
    case 'notify': {
      if (state.laneReview) return;
      phase('published');
      if ((c.dag === 'experiment' && c.config.experimentContinueDelivery) || state.verdict !== 'PASS' || state.notified) return;
      const summary = approved().split('\n')[1];
      notifyRun(c, 'experiment PASS', `Experiment verdict: PASS\n${summary}\nhttps://github.com/${c.config.repo}/issues/${c.issue}\nOperator decision: whether to file an implementation issue.\n`,
        { purpose: 'experiment-decision', required: true });
      return transition('published', { notified: true }, { notified: true });
    }
    default: throw new KitError(EXIT.usage, 'Unknown experiment operation');
  }
}
