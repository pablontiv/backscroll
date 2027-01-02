import { copyFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWrite, directory, EXIT, finalLine, identifier, KitError, lstat, pin, requireThat, run } from './runtime.mjs';
import { context, emit, json, linkedWorktree, oid, readBytes, readFile, readJson, rolePrompt, writeJson } from './lane.mjs';
import { git, gitRun, hook, requireReservedUpgrade, reservedRun, withRun } from './delivery.mjs';
import { blockRejectionFile } from './block-rejection.mjs';
import { InvalidIssueComment, issueCommentFile, parseDelivered, recordHarnessBlock } from './harness-report.mjs';
import { land, RepeatedBuildkiteFailure, startCI, waitForBranchCI } from './pr-ci.mjs';
import { deliveryRoutes } from './routing.mjs';
import { executeProbe, probeEvidence, probeInstructions, probeQaFiles, reuseFile, stageProbeAuthor } from './experiment-probe.mjs';
import { acceptancePlan } from './acceptance-plan.mjs';
import { checkDecision, evidenceDigest, matchesEvidence, qaVerdictCorrection } from './review.mjs';
import { deliveryScratch, removeAttemptScratch, removeDeliveryScratch } from './delivery-scratch.mjs';
import { vendorEngineCli } from './vendor-engine.mjs';
import { planGateReuse } from './gate-reuse.mjs';
import { retainControlEvidence } from './control-evidence.mjs';
import { cliCorrection } from './experiment-repair.mjs';
import { artifactLimit, retainedProposal } from './blocked-work.mjs';

const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url));
const logs = ['gate.log', 'diff.md', 'qa.log', 'ci.log', 'experiment.log'];
const controlLog = 'gate-control.log';
const qaAnswer = 'qa-original-answer.md';
const qaSummary = 'qa-summary.md';
const qaSummaryLimit = 8_000;
const diagnosticsLimit = 45_000;

function rejectionDiagnostics(summary, sections) {
  const marker = '[Truncated]\n';
  let remaining = diagnosticsLimit - summary.length - sections.reduce((n, { heading }) => n + heading.length, 0);
  if (remaining >= sections.reduce((n, { output }) => n + output.length, 0)) {
    return summary + sections.map(({ heading, output }) => heading + output).join('');
  }
  if (remaining < sections.length * (marker.length + 1)) {
    return `${summary.slice(0, diagnosticsLimit - marker.length)}\n${marker.trimEnd()}`;
  }
  // Give each failed gate a fair share, lending unused space from short outputs
  // to longer ones. Render in gate order, not allocation order.
  const excerpts = [...sections].sort((a, b) => a.output.length - b.output.length);
  const tails = new Map(excerpts.map((section, i) => {
    const limit = Math.floor(remaining / (excerpts.length - i));
    const output = section.output.length <= limit ? section.output : marker + section.output.slice(-(limit - marker.length));
    remaining -= output.length;
    return [section, output];
  }));
  return summary + sections.map(section => section.heading + tails.get(section)).join('');
}
// The recovery ladder reads this stage from the ledger.
export const probeStage = 'probe';
export const repeatedBuildkiteStage = 'buildkite_infrastructure';
const requirePhase = (a, phase) => requireThat(a.phase === phase, `Step requires ${phase}; current phase: ${a.phase}`);
const branch = c => git(c.path, ['branch', '--show-current']).trim();
const head = c => git(c.path, ['rev-parse', 'HEAD']).trim();
const dirty = c => git(c.path, ['status', '--porcelain', '-z']).length > 0;
const unchanged = (c, a) => !dirty(c) && head(c) === a.candidate && branch(c) === c.branch;
const qaDecision = (output, accepted = ['VERDICT: PASS', 'VERDICT: FAIL']) =>
  checkDecision(output, { marker: 'VERDICT:', accepted });

function qaIndex(stat, diff, gateLog, diagnostics, delivered) {
  const excerpt = (text, limit, source, tail = false) => {
    if (text.length <= limit) return text;
    const note = `[Truncated; see ${source}.]`;
    const length = limit - note.length - 1;
    return tail ? `${note}\n${text.slice(-length)}` : `${text.slice(0, length)}\n${note}`;
  };
  const hunkLimit = 3_000;
  const hunkNote = '\n[Truncated; see diff.md for all files and hunks.]';
  let hunks = '';
  // Unified diff content lines have a prefix (space, + or -), so only
  // the file and hunk headers match, including files with no text hunks.
  for (const [, header] of diff.matchAll(/(?:^|\n)((?:diff --git |@@ )[^\n]*)/g)) {
    if (hunks.length + header.length + 1 > hunkLimit - hunkNote.length) {
      hunks += hunkNote;
      break;
    }
    hunks += `${header}\n`;
  }
  const prefix = [
    '# QA evidence index',
    'Review against `issue.json`. The full patch and gate log are in `diff.md` and `gate.log`.',
    `## Diff stat\n${excerpt(stat.trimEnd(), 1_200, 'diff.md')}`,
    `## Hunk headers by file\n${hunks.trimEnd() || 'No hunk headers.'}`,
    `## Gate results\n${delivered ? 'There is no candidate change to gate; gate.log lists any base checks that ran.' : 'The deterministic gate step passed.'}\n${excerpt(gateLog.trimEnd(), 1_500, 'gate.log', true)}`,
    '## Previous rejection\n',
  ].join('\n\n');
  return `${prefix}${excerpt(diagnostics || 'None recorded.', qaSummaryLimit - prefix.length - 1, 'the prior attempt diagnostics')}\n`;
}

export function gateDiff(names) {
  return {
    diff: { valid: true, touches_dagu: names.some(name => name.startsWith('.dagu/')), touches_code: names.some(name => !name.startsWith('.dagu/')) },
    kit: {
      source: names.some(name => /^packages\/workflow-kit\/(?:cli\.mjs$|(?:bin|lib)\/)/.test(name)),
      vendor: names.some(name => name.startsWith('.dagu/vendor/workflow-kit/')),
    },
  };
}

const gateFailure = gates => {
  const failed = gates.filter(gate => gate.failed);
  return failed.length === 2 ? 'Code and Dagu gates' : failed[0]?.name;
};

function candidateGate(c, a, call, append, env = process.env, control = false) {
  return gateFailure(runCandidateGates(c, a, call, append, env, control));
}

function runCandidateGates(c, a, call, append, env, control = false, reuse = undefined) {
  const gates = [];
  if (a.diff.touches_code) {
    // Split only under a valid reuse policy. The remainder always runs.
    const result = call('gate-code', 'gate.log', reuse && { GATE_SEPARATE_CHECKS: reuse.names.join(' ') });
    gates.push({ name: 'Code gate', failed: result.status !== EXIT.pass, log: result.log });
  }
  if (a.diff.touches_dagu || a.kit?.source || c.upgrade) {
    // Keep routing identical, but check the control against its own pin,
    // never the candidate's authorized release.
    const upgrade = control ? undefined : c.upgrade;
    let version = upgrade?.version;
    if (!upgrade) {
      const lane = git(c.path, ['--no-replace-objects', 'show', `${a.base}:.dagu/lane.env`]);
      const pins = lane.split('\n').filter(line => line.startsWith('KIT_VERSION='));
      version = pins[0]?.slice('KIT_VERSION='.length);
      requireThat(pins.length === 1 && version && pin.test(version), 'Invalid KIT_VERSION in validated base', EXIT.unavailable);
    }
    const args = [upgrade?.engineDigest !== undefined ? vendorEngineCli(c, upgrade) : cli,
      'dagu-gate', '--repo', c.path, '--version', version, '--base', a.base];
    if (a.kit?.vendor || c.upgrade) {
      args.push('--verify-package', '--lane-repo', c.config.repo);
      if (!control) args.push('--allow-kit-upgrade');
    }
    if (upgrade) args.push('--release-source', upgrade.source, '--release-publication', upgrade.publication);
    const result = run(process.execPath, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    const log = Buffer.concat([result.stdout, result.stderr]);
    append('gate.log', log);
    if (control) append('gate.log', `\nDagu gate: exit ${result.status}\n`);
    requireThat(result.status === 0 || result.status === EXIT.reject, 'Dagu gate could not run', result.status);
    gates.push({ name: 'Dagu gate', failed: result.status !== EXIT.pass, log });
  }
  // Decide reuse last, so that nothing else in the gate can invalidate it.
  if (reuse) {
    const code = gates[0];
    for (const name of reuse.required()) {
      const result = call('gate-code', 'gate.log', { GATE_CHECK: name });
      const failed = result.status !== EXIT.pass;
      // Report only the failures once there is one.
      if (failed === code.failed) code.log = `${code.log}\n${result.log}`;
      else if (failed) Object.assign(code, { failed, log: result.log });
    }
  }
  return gates;
}

function createControl(c, a, dir) {
  const scratch = deliveryScratch(dir, 'control');
  const path = join(scratch, 'repo');
  const tmp = join(scratch, 't');
  const artifacts = join(scratch, 'artifacts');
  for (const entry of [path, tmp, artifacts]) mkdirSync(entry, { mode: 0o700 });
  const url = git(c.path, ['remote', 'get-url', 'origin']).trim();
  const origin = /^([^/:]+:|\/)/.test(url) ? url : resolve(linkedWorktree(c.checkout) ? c.config.root : c.path, url);
  git(path, ['init', '--quiet', '--template=', `--initial-branch=${c.branch}`]);
  git(path, ['fetch', '--no-tags', '--', c.path, a.base]);
  git(path, ['remote', 'add', 'origin', origin]);
  git(path, ['update-ref', `refs/remotes/origin/${c.config.base}`, a.base]);
  if (c.checkout === 'standalone') {
    git(path, ['config', 'core.excludesFile', '/dev/null']);
    git(path, ['config', 'core.attributesFile', '/dev/null']);
  }
  git(path, ['reset', '--hard', a.base]);
  const base = { ...c, path };
  requireThat(unchanged(base, { candidate: a.base }), 'Base control checkout is not clean', EXIT.unavailable);
  return { base, tmp, artifacts };
}

export function readBlock(c, step, artifact, handoff = undefined) {
  const status = recordHarnessBlock({ state: c.config.state, runState: c.runState, runId: c.runId,
    dag: c.dag, issue: Number(c.issue), step, artifact, handoff });
  requireThat(status === EXIT.pass, 'Harness reported an environment or tool block', status);
  const block = readJson(join(c.runState, 'harness-block.json'));
  return block?.step === step && block.kind === 'task' ? block : undefined;
}

export function stageHandoff(c, base, dir, role, purpose, files) {
  directory(dir);
  requireThat(oid.test(base), 'Missing or invalid base for Pi handoff', EXIT.unavailable);
  const atBase = args => git(c.path, ['--no-replace-objects', ...args]);
  // Check presence separately so an absent file is optional, but a Git failure is not.
  const mode = atBase(['ls-tree', '--format=%(objectmode)', base, '--', 'AGENTS.md']).trim();
  const baseAgents = mode.startsWith('100') ? atBase(['show', `${base}:AGENTS.md`]) : undefined;
  atomicWrite(join(dir, 'role.md'), rolePrompt(c, role, purpose, baseAgents));
  for (const [name, data] of Object.entries(files)) atomicWrite(join(dir, name), data);
  return dir;
}

export function attempt(args) {
  const c = context(args, 'attempt');
  const id = c.values['attempt-id'] ?? process.env.ATTEMPT_ID;
  requireThat(id && identifier.test(id), 'attempt requires a unique child --attempt-id');
  // Publication only reads the gate state and owns the PR journal until
  // Dagu joins both branches. Do not take the run lock held by probe hooks.
  if (c.step === 'start-ci') {
    const r = reservedRun(c);
    const ledger = readJson(join(r.runState, 'attempt-ledger.json'));
    const dir = join(r.runState, 'attempts', id);
    const a = readJson(join(dir, 'state.json'));
    requireThat(ledger?.active === id && !ledger.result && a?.gatePassed, 'CI publication requires the active gated candidate');
    if (cliCorrection(r) || a.delivered || r.config.deliverIntegrated || r.config.branchCI || lstat(join(r.config.lanePath, 'hooks', 'deliver.sh'))) return;
    const log = message => writeFileSync(join(dir, 'ci.log'), message ?? '', { flag: 'a' });
    try { return startCI(r, a.candidate, a.base, log); }
    catch (error) { log(`\n${error.message}\n`); throw error; }
  }
  return withRun(c, r => {
    const marker = join(r.runState, 'attempt-ci-deadline');
    if (r.step === 'begin') rmSync(marker, { force: true });
    try { return advance(r, id); }
    catch (error) {
      if (error instanceof KitError && error.status === EXIT.deadline && ['branch-ci', 'deliver', 'deliver-integrated'].includes(r.step)) {
        atomicWrite(marker, `${r.step.replaceAll('-', '_')}:${EXIT.deadline}\n`);
      }
      throw error;
    }
  });
}

function advance(c, id) {
  const correction = cliCorrection(c);
  const correctionBrief = correction ? `Code-only correction for a reviewed experiment FAIL (report ${correction.reportDigest}, base ${correction.base}). Fix only the confirmed CLI defect and add or update its regression test. Do not perform host work or deliver the original issue. Read cli-correction.json for the exact scope and reviewed-fail.md for evidence.` : '';
  const report = correction && readBytes(join(c.runState, 'reviewed-fail.md'), c.config.reportLimit + 1);
  requireThat(!correction || evidenceDigest(report) === correction.reportDigest, 'Reviewed CLI correction report changed', EXIT.unavailable);
  const correctionFiles = correction ? { 'cli-correction.json': JSON.stringify(correction, null, 2), 'reviewed-fail.md': report } : {};
  const prepared = readJson(join(c.runState, 'prepared.json'));
  requireThat(prepared && directory(c.path), 'Run has not been prepared');
  const ledgerFile = join(c.runState, 'attempt-ledger.json');
  const ledger = readJson(ledgerFile) ?? { count: 0, revalidate: false };
  const dir = join(c.runState, 'attempts', id);
  const path = join(dir, 'state.json');
  const put = (name, data) => atomicWrite(join(dir, name), data);
  const append = (name, data) => writeFileSync(join(dir, name), data ?? '', { flag: 'a' });
  const read = name => readFile(join(dir, name), artifactLimit);
  directory(dir, { create: c.step === 'begin' });
  let a = readJson(path);
  function priorState() {
    if (!identifier.test(a.revalidateFrom ?? '')) return;
    try { return readJson(join(c.runState, 'attempts', a.revalidateFrom, 'state.json')); }
    catch (error) {
      if (!c.config.gateReuse) throw error;
      append('gate.log', 'Gate reuse: unreadable prior state; running the full gate.\n');
    }
  }
  const save = () => writeJson(path, a);
  const progress = (phase, output = {}) => { a.phase = phase; save(); emit(output); };
  const correctionEnabled = c.step === 'verify-qa' && process.env.QA_VERDICT_CORRECTION === 'true';
  const noCorrection = correctionEnabled ? { correct: false } : {};
  function reject(stage, summary, detail = '', blocked = false) {
    const sections = Array.isArray(detail) ? detail : detail ? [{ heading: '\n', output: detail }] : [];
    put('diagnostics', rejectionDiagnostics(summary, sections));
    a.rejection = { stage, blocked, summary };
    progress('rejected', { passed: false, validate: false, valid: false, mode: 'rejected', author_experiment: false, repair: false,
      ...(c.step === 'gate' ? { branch_ci: false, run_experiment: false } : {}), ...noCorrection, stage });
    return EXIT.reject;
  }
  const artifact = c.values.artifact && resolve(c.values.artifact);
  const readArtifact = () => {
    requireThat(artifact, `${c.step} requires --artifact FILE`);
    return readFile(artifact);
  };
  const tmp = () => deliveryScratch(dir, 'attempt');
  const hookEnv = () => ({ ATTEMPT_ID: id, ATTEMPT_DIR: dir, ARTIFACTS: dir, CANDIDATE: a.candidate ?? '', VALIDATED_BASE: a.base ?? '',
    TOUCHES_DAGU: String(Boolean(a.diff?.touches_dagu)), TOUCHES_CODE: String(Boolean(a.diff?.touches_code)), HARNESS_ARTIFACT: artifact ?? '',
    // A gate nested in another gate must not inherit its split.
    GATE_CHECK: '', GATE_SEPARATE_CHECKS: '' });
  function callHook(ctx, name, record, env, phase) {
    const liveStderr = name === 'experiment' && c.config.repair && phase !== 'plan';
    const check = name === 'gate-code' || name === 'experiment';
    const result = hook(ctx, name, { phase, liveStderr, required: check, temporaryDaguHome: name === 'experiment', env });
    record(result);
    requireThat(result.status === 0 || result.status === EXIT.reject, `${name} hook failed`, result.status === EXIT.baseMoved ? EXIT.unavailable : result.status);
    return result;
  }
  const call = (name, log, extra = {}, phase = c.step) =>
    callHook(c, name, result => append(log, result.log), { ...hookEnv(), TMPDIR: tmp(), ...extra }, phase);

  function rejectWithControl(stage, summary, gateDetails) {
    const note = message => {
      const line = `Base control: ${message} (see ${controlLog}).\n`;
      append('gate.log', `\n${line}`);
      return line.trim();
    };
    put(controlLog, `Validated base ${a.base}; replay through ${stage}.\n`);
    try {
      let control;
      try { control = createControl(c, a, dir); }
      catch (error) {
        append(controlLog, `Setup failed: ${error.message}\n`);
        const decision = note('could not be set up; charging the candidate rejection');
        return reject(stage, `${summary} ${decision}`, gateDetails ?? read('gate.log'));
      }
      const { base, tmp, artifacts } = control;
      const baseEnv = { ...hookEnv(), CANDIDATE: a.base, TMPDIR: tmp, ATTEMPT_DIR: artifacts, ARTIFACTS: artifacts };
      const replayHook = (name, phase) => callHook(base, name, result => {
        append(controlLog, result.log);
        append(controlLog, `\n${name}: exit ${result.status}\n`);
      }, baseEnv, phase);
      try {
        // A gate needs the dependencies of its own checkout. An install
        // rejection, by contrast, is compared only with the base install.
        requireThat(replayHook('install', 'install').status === EXIT.pass, 'Install rejected the unchanged base');
        if (stage === 'gate') {
          const gates = candidateGate(base, a, name => replayHook(name, 'gate'), (_log, data) => append(controlLog, data),
            { ...process.env, TMPDIR: tmp }, true);
          requireThat(!gates, `${gates} rejected the unchanged base`);
          requireThat(unchanged(base, { candidate: a.base }), 'Gate changed the base checkout');
        }
      } catch (error) {
        append(controlLog, `Replay failed: ${error.message}\n`);
        try { append(controlLog, retainControlEvidence(artifacts, dir)); }
        catch { /* Evidence retention must not override the replay verdict. */ }
        throw new KitError(EXIT.unavailable, `${note('failed on the unchanged base; no attempt charged')} ${join(dir, controlLog)}`);
      }
      append(controlLog, 'Result: PASS\n');
      const decision = note('passed on the unchanged base');
      return gateDetails ? reject(stage, `${summary} ${decision}`, gateDetails) : reject(stage, summary, read('gate.log'));
    } finally {
      try { removeDeliveryScratch(dir, 'control'); }
      catch (error) { append(controlLog, `Could not remove control scratch: ${error.message}\n`); }
    }
  }
  const experimentEnv = { REVALIDATE: String(ledger.revalidate) };
  const branchCI = c.config.branchCI && !a?.delivered && (correction || !lstat(join(c.config.lanePath, 'hooks', 'deliver.sh')));
  function stageQa(evidence = {}, assertionChanged = false) {
    const qa = join(c.sessions, 'qa');
    for (const name of [qaAnswer, qaSummary, 'acceptance-plan.json', 'ci.log', 'experiment.sh', ...probeQaFiles]) rmSync(join(qa, name), { force: true });
    const issue = readFile(join(c.runState, 'issue.json'));
    const diff = readBytes(join(dir, 'diff.md'), artifactLimit);
    const gateLog = readBytes(join(dir, 'gate.log'), artifactLimit);
    const statRange = a.delivered ? [`${a.delivered.commit}^`, a.delivered.commit] : [`${a.base}...${a.candidate}`];
    const stat = git(c.path, ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--stat=75,55,12', ...statRange]);
    const files = { 'issue.json': issue, 'gate.log': gateLog, 'diff.md': diff, 'experiment.log': read('experiment.log'), ...evidence,
      [qaSummary]: qaIndex(stat, diff.toString('utf8'), gateLog.toString('utf8'), ledger.diagnostics, a.delivered), ...correctionFiles };
    if (branchCI) files['ci.log'] = read('ci.log');
    if (a.experimentPlan !== 'skip' && (c.config.repair || a.splitProbe) && lstat(join(dir, 'experiment.sh'))) files['experiment.sh'] = read('experiment.sh');
    const hasProbe = Object.hasOwn(evidence, 'experiment-evidence.json');
    if (hasProbe && c.config.acceptancePlanning) {
      const plan = join(dir, 'acceptance-plan.json');
      files['acceptance-plan.json'] = lstat(plan) ? readFile(plan) : `${JSON.stringify(acceptancePlan(json(issue).body), null, 2)}\n`;
    }
    const audit = hasProbe ?
      ' Use the original criteria in issue.json. Audit experiment-evidence.json, the script snapshots and both control outputs. Verify that the controls independently exercise the original criteria, any repair addresses the recorded failure, and the final assertion tests the issue criteria without weakening them.' : '';
    const assertionNotice = assertionChanged ? ' The assertion changed during repair. Compare both versions against the issue criteria.' : '';
    a.qaEvidence = Object.fromEntries(Object.entries(files).map(([name, bytes]) => [name, evidenceDigest(bytes)]));
    a.auditQaEvidence = Boolean(correction || hasProbe || branchCI);
    const ciNotice = branchCI ? ' Read ci.log for the passing branch build and exact-candidate artifact links.' : '';
    const subject = a.delivered
      ? `There is no candidate to review. The implementer claims that commit ${a.delivered.commit} already delivered this issue: ${a.delivered.summary} ` +
        `The checkout is the current base ${a.base}; diff.md shows only the claimed commit. Treat the claim as unverified. ` +
        'Check every original acceptance criterion in issue.json against the checkout, with evidence for each. PASS closes the issue without a new change. ' +
        'Return FAIL and name the gap if any criterion is unmet, or if evidence that the issue requires is missing.'
      : correction ? `${correctionBrief} Reject changes outside that scope or a test that does not regress on the uncorrected CLI.` : 'Review the unchanged candidate and private evidence.';
    const qaDir = stageHandoff(c, a.base, qa, 'qa', `${subject}${ciNotice}${audit}${assertionNotice} Finish with VERDICT: PASS, VERDICT: FAIL, or a structured BLOCKED verdict.`, files);
    return progress('experiment_checked', { passed: true, repair: false, qa_dir: qaDir });
  }
  if (c.step === 'begin') {
    if (c.upgrade) requireReservedUpgrade(c);
    if (ledger.active === id) {
      requireThat((a?.phase === 'begun' || (a?.phase === 'rejected' && !a.begin.validate)) && !ledger.result,
        'Attempt has already advanced');
      return emit(a.begin);
    }
    requireThat(!a && (!ledger.active || ledger.result?.outcome === 'retry'), 'Prior attempt is unfinished or terminal');
    const canImplement = !ledger.revalidate && ledger.count < c.config.max;
    const issue = canImplement ? readFile(join(c.runState, 'issue.json')) : undefined;
    let hold;
    if (canImplement && c.config.acceptancePlanning && !correction) {
      const body = json(issue)?.body;
      requireThat(typeof body === 'string', 'Missing acceptance planning issue snapshot', EXIT.unavailable);
      const plan = acceptancePlan(body);
      writeJson(join(dir, 'acceptance-plan.json'), plan);
      if (plan.status === 'hold') hold = plan.findings[0];
    }
    const implement = canImplement && !hold;
    const validate = implement || ledger.revalidate;
    if (ledger.revalidate) requireThat(ledger.models, 'Missing original candidate routing; pause and escalate to Pones', EXIT.unavailable);
    const models = ledger.revalidate ? ledger.models : implement ? deliveryRoutes(c.config) : {};
    const begin = { implement, validate, count: ledger.count, artifacts: dir,
      sandbox_mode: c.config.sandbox, impl_model: '', qa_model: '', ...models };
    for (const log of logs) put(log, '');
    rmSync(join(c.runState, 'harness-block.json'), { force: true });
    rmSync(join(c.runState, blockRejectionFile), { force: true });
    const implementationDir = join(c.sessions, 'implement');
    const stagedGateLog = join(implementationDir, 'gate.log');
    rmSync(stagedGateLog, { force: true });
    rmSync(join(implementationDir, 'proposal.patch'), { force: true });
    rmSync(join(implementationDir, 'previous-issue-body.md'), { force: true });
    rmSync(join(implementationDir, issueCommentFile), { force: true });
    let implementationBase;
    if (implement) {
      const priorGate = ledger.result?.stage === 'gate' && identifier.test(ledger.active);
      const prior = ledger.diagnostics ? `\nPrevious rejection\n${ledger.diagnostics}\n` : '';
      let release = '';
      if (c.upgrade) {
        const command = lstat(join(c.path, '.dagu/vendor/workflow-kit')) ? 'update' : 'install';
        const args = [c.upgrade.engineDigest !== undefined ? vendorEngineCli(c, c.upgrade) : cli,
          'vendor', command, '--target', c.path, '--state', join(c.runState, 'kit-release'),
          '--source', c.upgrade.source, '--publication', c.upgrade.publication, '--lane-repo', c.config.repo];
        // The worker, not the model, reads the initial bundle and stages the
        // candidate. A patch conflict is repairable in the lane, not an outage.
        let staging = '';
        if (ledger.count === 0) {
          const result = run(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
          append('gate.log', Buffer.concat([result.stdout, result.stderr]));
          requireThat(result.status === 0 || result.status === EXIT.reject,
            'Could not stage the authorized kit release; check worker bundle access and lane inputs (see gate.log)', EXIT.unavailable);
          staging = `Initial worker staging: ${(result.status === 0 ? result.stdout : result.stderr).toString('utf8').trim()}\n`;
        }
        release = `\nVerified worker release: ${c.upgrade.version}. Review and commit the staged update. If lane patches need repair, use the same installer after editing the lane patches; do not fetch private sources or substitute another pin.\n${staging}${[process.execPath, ...args].map(value => "'" + value.replaceAll("'", "'\\''") + "'").join(' ')}\n`;
      }
      const gateLogNote = priorGate ? '\nThe full rejected attempt log is staged alongside this brief as `gate.log`.\n' : '';
      const { l2Proposal } = ledger;
      const retained = !ledger.active && !l2Proposal && retainedProposal(c, issue);
      const proposal = l2Proposal ? readBytes(join(c.sessions, 'l2', 'proposal.patch'), artifactLimit) : retained?.patch;
      implementationBase = l2Proposal?.base;
      if (implementationBase) {
        requireThat(oid.test(implementationBase) && branch(c) === c.branch, 'Cannot start the whole L2 candidate on the reserved branch', EXIT.unavailable);
        git(c.path, ['reset', '--hard', implementationBase]);
        git(c.path, ['clean', '-fd']);
      }
      const changedBody = retained && retained.previousBody !== undefined;
      let proposalNote = '';
      if (retained) {
        proposalNote = `\nReference only: \`proposal.patch\` contains work from blocked run ${retained.runId}, based on ${retained.base}.\n` +
          `That run reported BLOCKED ${retained.kind}: ${retained.summary}\n` +
          'The patch has not been proved or applied. Stay on the current base and adapt or discard it against the current issue.\n' +
          (changedBody ? 'The issue body changed; compare `previous-issue-body.md` with the current issue JSON above.\n' : '');
      } else if (proposal) {
        proposalNote = '\nL2 proved `proposal.patch`, staged next to this brief. ' +
          (implementationBase ? `This checkout was reset to the proof base ${implementationBase} (origin/${c.config.base} at L2 staging). ` : '') +
          'Apply the patch from the issue worktree, review it against the issue, and commit the candidate.\n';
      }
      const brief = `${c.config.repo}#${c.issue} against origin/${c.config.base}.\n\n${correctionBrief ? `${correctionBrief}\n\n` : ''}${issue}${release}\nImplementation attempt ${ledger.count + 1} of ${c.config.max}. Commit the candidate in this checkout.\n${proposalNote}${prior}${gateLogNote}`;
      begin.implementation_dir = stageHandoff(c, implementationBase ?? prepared.base_commit, implementationDir, 'impl', 'Read implementation.md and commit your candidate. Report unavailable prerequisites with a structured BLOCKED verdict.',
        { 'implementation.md': brief, ...correctionFiles, ...(proposal && { 'proposal.patch': proposal }),
          ...(changedBody && { 'previous-issue-body.md': retained.previousBody }) });
      if (priorGate) copyFileSync(join(c.runState, 'attempts', ledger.active, 'gate.log'), stagedGateLog);
    }
    a = { phase: 'begun', begin, implementationBase, revalidateFrom: (c.config.deliverIntegrated || c.config.gateReuse) && ledger.revalidate ? ledger.active : undefined };
    if (!begin.validate) {
      a.phase = 'rejected';
      a.rejection = hold ? { stage: 'acceptance_planning', blocked: true, summary: hold }
        : { stage: 'budget', blocked: false, summary: ledger.summary ?? 'No implementation attempts remain.' };
      put('diagnostics', hold ?? ledger.diagnostics ?? a.rejection.summary);
    }
    save();
    writeJson(ledgerFile, { ...ledger, active: id, result: undefined, l2Proposal: undefined });
    return emit(begin);
  }
  requireThat(a && ledger.active === id, 'Not the active child attempt');
  if (c.step === 'finish') {
    if (ledger.result) return emit(ledger.result);
    requireThat(['rejected', 'base_moved', 'landed'].includes(a.phase), 'Cannot finish before a candidate outcome');
    removeAttemptScratch(dir);
    const baseMoved = a.phase === 'base_moved';
    const baseMoves = (ledger.baseMoves ?? 0) + Number(baseMoved);
    // Fail the child rather than publishing an outcome older lanes would ignore.
    requireThat(!baseMoved || baseMoves <= c.config.maxBaseMoves,
      `MAX_BASE_MOVES limit (${c.config.maxBaseMoves}) exceeded; no attempt charged`, EXIT.unavailable);
    // Charge the implementation once it lands or is rejected, not while revalidating it.
    const charge = !baseMoved && !a.rejection?.blocked && (a.begin.implement || ledger.revalidate) && ledger.count < c.config.max;
    const count = ledger.count + Number(charge);
    const outcome = a.phase === 'landed' ? 'pass' : baseMoved ? 'retry' : a.rejection.blocked ? 'blocked' : count >= c.config.max ? 'exhausted' : 'retry';
    const result = { outcome, count, commit: a.commit ?? '', stage: a.rejection?.stage ?? a.phase,
      ...(a.phase === 'landed' ? { comparison_base: a.base, ...(a.delivered && { verified_at: a.base }) } : {}) };
    if (a.splitProbe && !baseMoved) rmSync(join(c.runState, reuseFile), { force: true });
    if (c.config.repair && !baseMoved) {
      rmSync(join(c.runState, 'reusable-experiment.sh'), { force: true });
      if (a.phase === 'landed') for (const file of ['prior-experiment.sh', 'prior-experiment.log']) rmSync(join(c.runState, file), { force: true });
    }
    writeJson(ledgerFile, { active: id, count, baseMoves, result, revalidate: baseMoved,
      models: { impl_model: a.begin.impl_model, qa_model: a.begin.qa_model }, probe: ledger.probe,
      summary: a.rejection?.summary, diagnostics: a.rejection ? read('diagnostics') : undefined });
    return emit(result);
  }
  requireThat(!ledger.result, 'Attempt has already finished');
  switch (c.step) {
    case 'verify-impl': {
      requirePhase(a, 'begun');
      if (a.begin.implement) {
        // Legacy lane YAML only calls this verifier after a successful launch.
        const exitCode = c.values['impl-exit-code'] ?? '0';
        if (exitCode === String(EXIT.bashIdle)) {
          return reject('implement', 'The Bash inactivity watchdog interrupted implementation after a Bash call had no output updates. Check partial work before retrying; the interruption alone does not establish a candidate defect.');
        }
        requireThat(exitCode === '0', 'Implementation agent did not complete', EXIT.unavailable);
        readArtifact();
        try {
          const block = readBlock(c, 'implement', artifact, a.begin.implementation_dir);
          if (block) return reject('harness_blocked', block.summary, '', true);
        } catch (error) {
          if (error instanceof InvalidIssueComment) return reject('implement', error.message);
          throw error;
        }
        const delivered = parseDelivered(readArtifact());
        if (delivered?.malformed) {
          return reject('implement', 'Malformed DELIVERED verdict: expected the full 40-character commit and one public-safe reason of at most 500 characters.');
        }
        if (delivered && correction) return reject('implement', 'A CLI correction requires a new scoped candidate and regression test.');
        if (delivered && c.upgrade) return reject('implement', 'A kit upgrade run must commit the authorized update.');
        if (delivered) a.delivered = delivered;
      }
      return progress('impl_verified', { validate: true });
    }
    case 'inspect': {
      requirePhase(a, 'impl_verified');
      requireThat(branch(c) === c.branch, 'Agent left the reserved branch', EXIT.unavailable);
      if (dirty(c)) return reject('inspect', 'The candidate has uncommitted changes.', git(c.path, ['status', '--porcelain']));
      const ref = `refs/remotes/origin/${c.config.base}`;
      git(c.path, ['fetch', '--no-tags', 'origin', `+refs/heads/${c.config.base}:${ref}`], EXIT.transient);
      a.base = git(c.path, ['rev-parse', '--verify', `${ref}^{commit}`]).trim();
      if (c.config.deliverIntegrated && identifier.test(a.revalidateFrom ?? '') && lstat(join(c.config.lanePath, 'hooks', 'deliver.sh'))) {
        const priorDir = join(c.runState, 'attempts', a.revalidateFrom);
        const prior = priorState();
        const current = head(c);
        if (prior?.phase === 'base_moved' && prior.candidate === current) {
          const contained = gitRun(c.path, ['merge-base', '--is-ancestor', current, a.base]).status;
          requireThat([0, 1].includes(contained), 'Could not check integrated candidate ancestry', EXIT.unavailable);
          if (contained === 0) {
            const result = hook(c, 'deliver', { phase: 'check-integrated', required: true, env: {
              ...hookEnv(), TMPDIR: tmp(), CANDIDATE: current, VALIDATED_BASE: prior.base, APPROVED_ATTEMPT_DIR: priorDir,
            } });
            append('ci.log', result.log);
            if (result.status === EXIT.reject) return reject('inspect', 'Integrated candidate has no matching prior draft approval.');
            requireThat(result.status === EXIT.pass, 'Could not verify integrated candidate approval',
              result.status === EXIT.baseMoved ? EXIT.unavailable : result.status);
            // The approval and delivery hook refer to the original validated base.
            a.candidate = current;
            a.base = prior.base;
            a.approvedAttemptDir = priorDir;
            return progress('integrated', { valid: false, mode: 'integrated' });
          }
        }
      }
      const ancestor = gitRun(c.path, ['merge-base', '--is-ancestor', a.base, 'HEAD']).status;
      requireThat([0, 1].includes(ancestor), 'Could not check candidate ancestry', EXIT.unavailable);
      if (ancestor === 1) {
        const rebase = gitRun(c.path, ['-c', 'rebase.updateRefs=false', 'rebase', a.base], { stdio: ['ignore', 'pipe', 'pipe'] });
        append('gate.log', Buffer.concat([rebase.stdout, rebase.stderr]));
        if (rebase.status !== 0) {
          requireThat(git(c.path, ['ls-files', '--unmerged', '-z']), 'git rebase failed without a candidate conflict', EXIT.unavailable);
          git(c.path, ['rebase', '--abort']);
          return reject('rebase', `Rebase conflict. Rebase onto origin/${c.config.base}, resolve the conflicts and commit.`, read('gate.log'));
        }
      }
      a.candidate = head(c);
      const paths = gitRun(c.path, ['diff', '--name-only', '--no-renames', '-z', `${a.base}...HEAD`]);
      requireThat(paths.status === 0, 'Could not inspect changed paths', EXIT.unavailable);
      put('paths', paths.stdout);
      const names = paths.stdout.toString('utf8').split('\0').slice(0, -1);
      if (correction && (names.length !== 2 || !names.includes(correction.source) || !names.includes(correction.test) ||
          names.some(name => !/^100(?:644|755) blob /.test(git(c.path, ['ls-tree', 'HEAD', '--', name]))))) {
        return reject('inspect', 'The CLI correction must change exactly the reviewed source and regression-test files, both regular files.');
      }
      if (a.delivered) {
        const { commit } = a.delivered;
        if (names.length) return reject('inspect', 'The implementer reported the issue as already delivered but also committed changes.');
        // An unknown object is a bad claim, not a Git outage: the base was just fetched.
        if (gitRun(c.path, ['cat-file', '-e', `${commit}^{commit}`]).status !== 0 ||
            gitRun(c.path, ['merge-base', '--is-ancestor', commit, a.base]).status !== 0 ||
            gitRun(c.path, ['cat-file', '-e', `${commit}^^{commit}`]).status !== 0) {
          return reject('inspect', `The reported delivery commit ${commit} is not a landed change on origin/${c.config.base}.`);
        }
        const patch = git(c.path, ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--binary', `${commit}^`, commit]);
        put('diff.md', `# Already delivered: ${commit}\n\nReviewed base ${a.base} (${c.config.base}). There is no candidate change.\n\n\`\`\`\`diff\n${patch}\`\`\`\`\n`);
        append('gate.log', `No candidate change. Reported as already delivered by ${commit}.\n`);
        Object.assign(a, gateDiff([]));
        return progress('inspected', { ...a.diff, mode: 'candidate' });
      }
      if (!names.length) return reject('inspect', 'No committed candidate changes against the current base.');
      const patch = git(c.path, ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--binary', `${a.base}...HEAD`]);
      put('diff.md', `# Candidate ${a.candidate}\n\nBase ${a.base} (${c.config.base})\n\n\`\`\`\`diff\n${patch}\`\`\`\`\n`);
      Object.assign(a, gateDiff(names));
      return progress('inspected', { ...a.diff, mode: 'candidate' });
    }
    case 'install': {
      requirePhase(a, 'inspected');
      const result = call('install', 'gate.log');
      return result.status === EXIT.reject ? rejectWithControl('install', 'Dependency installation rejected the candidate.') :
        progress('installed', { passed: true });
    }
    case 'gate': {
      requirePhase(a, 'installed');
      if (c.upgrade) requireReservedUpgrade(c);
      const reuse = c.config.gateReuse && a.diff.touches_code
        ? planGateReuse(c, a, id, priorState(), { ...hookEnv(), TMPDIR: tmp() }, message => append('gate.log', message), () => unchanged(c, a)) : undefined;
      const gates = runCandidateGates(c, a, call, append, { ...process.env, TMPDIR: tmp() }, false, reuse);
      const failure = gateFailure(gates);
      if (failure || !unchanged(c, a)) {
        const details = gates.map(({ name, failed, log }) => failed
          ? { heading: `\n\n${name}: failed.\n`, output: log.toString('utf8') }
          : { heading: `\n\n${name}: passed.`, output: '' });
        return rejectWithControl('gate', failure ? `${failure} rejected the candidate.` : 'Gate changed the validated checkout.', details);
      }
      a.gateChecks = reuse?.evidence();
      const inline = c.config.inline && !a.delivered && !correction;
      a.splitProbe = inline && c.config.experimentProtocol === 'split-v1';
      requireThat(!a.splitProbe || !c.config.experimentLiveHost, 'Split inline experiments do not run live-host probes');
      const purpose = a.splitProbe ? probeInstructions : 'Prepare the inline experiment evidence as instructed by the lane.';
      const issue = inline ? readFile(join(c.runState, 'issue.json')) : undefined;
      if (a.splitProbe) a.probeIssueDigest = evidenceDigest(issue);
      // What L1 or L2 found wrong with this issue's probes, for every later author.
      const diagnosis = a.splitProbe && ledger.probe;
      rmSync(join(c.sessions, 'experiment_author', 'diagnosis.md'), { force: true });
      const authorDir = inline ? stageHandoff(c, a.base, join(c.sessions, 'experiment_author'), 'experiment',
        `${purpose}${diagnosis ? ' Earlier probes for this issue were invalid. Read diagnosis.md first and start from the scripts in the evidence directory it names.' : ''} Report unavailable prerequisites with a structured BLOCKED verdict.`, {
          'issue.json': issue, 'gate.log': read('gate.log'), 'diff.md': read('diff.md'),
          ...(diagnosis ? { 'diagnosis.md': diagnosis } : {}),
        }) : undefined;
      let plan = inline ? 'author' : 'skip';
      if (a.splitProbe) plan = stageProbeAuthor(c, authorDir, ledger.revalidate, a.probeIssueDigest);
      else if (inline && c.config.repair) {
        const result = call('experiment', 'experiment-plan.log', experimentEnv, 'plan');
        plan = result.output.trim();
        requireThat(result.status === 0 && ['author', 'reuse', 'skip'].includes(plan), 'Invalid experiment plan', EXIT.unavailable);
      }
      a.experimentPlan = plan;
      a.gatePassed = true;
      return progress('gated', { passed: true, branch_ci: Boolean(branchCI), experiment_inline: inline,
        run_experiment: plan !== 'skip', author_experiment: plan === 'author', experiment_author_dir: authorDir });
    }
    case 'branch-ci': {
      requirePhase(a, 'gated');
      if (!branchCI) return emit({ passed: true });
      try {
        waitForBranchCI(c, a.candidate, a.base, message => append('ci.log', message));
        a.branchCiPassed = true;
        return progress('gated', { passed: true });
      } catch (error) {
        append('ci.log', `\n${error.message}\n`);
        if (error instanceof KitError) {
          if (error.status === EXIT.reject) return reject('branch-ci', error.message, read('ci.log'));
          if (error.status === EXIT.baseMoved) { progress('base_moved', { passed: false }); return EXIT.baseMoved; }
        }
        throw error;
      }
    }
    case 'stage-qa': {
      requirePhase(a, 'gated');
      requireThat(a.experimentPlan === 'skip' && (!branchCI || a.branchCiPassed), 'QA staging requires completed checks and no inline experiment');
      return stageQa();
    }
    case 'experiment':
    case 'experiment-retry': {
      const retry = c.step === 'experiment-retry';
      requirePhase(a, retry ? 'experiment_repair' : 'gated');
      requireThat(!branchCI || a.branchCiPassed, 'QA staging requires passing branch CI for this attempt');
      const blockReport = () => {
        if (!artifact) return;
        readArtifact();
        return readBlock(c, retry ? 'experiment_repair' : 'experiment_author', artifact);
      };
      if (a.splitProbe && a.experimentPlan !== 'skip') {
        const author = join(c.sessions, 'experiment_author');
        const result = executeProbe({ c, dir, retry, author, issueDigest: a.probeIssueDigest,
          repairEnabled: c.config.repair, readBlock: blockReport });
        const { files, log, issues, assertionChanged } = probeEvidence(dir);
        put('experiment.log', log);
        put('experiment-evidence.json', files['experiment-evidence.json']);
        requireThat(!issues.length, issues[0], EXIT.unavailable);
        requireThat(result.outcome !== 'infrastructure', result.summary, result.status);
        if (result.outcome === 'blocked') return reject('harness_blocked', result.summary, '', true);
        // The probe never judged the candidate: L1 finds out why in this run,
        // and Delivery repeats the probe on the same candidate.
        const inconclusive = summary => reject(probeStage, `${summary} No implementation attempt charged. ` +
          `Candidate: ${c.path}. Probe scripts and logs: ${join(dir, 'experiment-evidence')}`, log, true);
        if (!unchanged(c, a)) return inconclusive('Experiment changed the validated checkout.');
        if (result.outcome === 'repair') {
          const outage = result.unavailable
            ? `${result.summary}. If these scripts cause it, repair them. If something outside them is down, change nothing: the probe runs once more.\n\n` : '';
          const repairInstructions = result.repairTarget === 'assertion'
            ? 'Repair authorization: You may edit experiment.sh without changing the original expected behavior, and fixture.sh if needed. Keep controls.sh byte-identical.'
            : result.repairTarget === 'controls'
              ? 'Repair authorization: edit controls.sh only to fix control setup, not the expected results. Keep experiment.sh and fixture.sh byte-identical.'
              : 'Repair authorization: edit fixture.sh only; keep experiment.sh and controls.sh byte-identical.';
          atomicWrite(join(author, 'experiment.log'), `${outage}${repairInstructions}\n\n${log}`);
          return progress('experiment_repair', { passed: false, repair: true });
        }
        if (result.outcome === 'candidate') return reject('experiment', result.summary, `Private evidence: ${join(dir, 'experiment-evidence')}`);
        if (result.outcome !== 'pass') return inconclusive(result.summary);
        const round = retry ? 'repair' : 'original';
        put('experiment.sh', files[`experiment-${round}-experiment.sh`]);
        writeJson(join(c.runState, reuseFile), { id, round });
        a.inlineEvidence = retry ? 'After one repair, both controls and the candidate assertion passed.'
          : 'Both controls and the candidate assertion passed.';
        return stageQa(files, assertionChanged);
      }
      if (a.experimentPlan !== 'skip') {
        const block = blockReport();
        if (block) return reject('harness_blocked', block.summary, '', true);
        const result = call('experiment', 'experiment.log', experimentEnv);
        if (!unchanged(c, a)) return reject('experiment', 'Experiment changed the validated checkout.');
        if (result.status === EXIT.reject) {
          if (c.config.repair && !retry) return progress('experiment_repair', { passed: false, repair: true });
          return reject('experiment', 'The sandbox experiment rejected the candidate.', read('experiment.log'));
        }
        a.inlineEvidence = retry ? 'The sandbox experiment passed after one repair.' : 'The sandbox experiment passed.';
      }
      return stageQa();
    }
    case 'verify-qa':
    case 'verify-qa-correction': {
      const corrected = c.step === 'verify-qa-correction';
      requirePhase(a, corrected ? 'qa_correction' : 'experiment_checked');
      const response = readArtifact();
      const qaDir = join(c.sessions, 'qa');
      const invalid = 'QA must return exactly one final verdict line (VERDICT: PASS or VERDICT: FAIL).';
      const checkEvidence = (evidence = a.qaEvidence) => {
        for (const [name, digest] of Object.entries(evidence ?? {})) {
          requireThat(matchesEvidence(readBytes(join(qaDir, name), artifactLimit), digest),
            'Staged delivery review evidence changed', EXIT.unavailable);
        }
      };
      const changed = () => reject('verify-qa', 'The candidate changed during QA verification.', read('qa.log'));
      let verdict;
      if (corrected) {
        checkEvidence({ ...a.qaEvidence, [qaAnswer]: a.qaCorrection.digest });
        const original = readFile(join(qaDir, qaAnswer));
        put('qa.log', `${original}\n\n--- QA verdict correction ---\n${response}`);
        if (!unchanged(c, a)) return changed();
        const result = checkDecision(response, { marker: 'VERDICT:', accepted: ['VERDICT: PASS', 'VERDICT: FAIL'], exact: true });
        verdict = result.decision;
        if (result.problem || (a.qaCorrection.expected && verdict !== a.qaCorrection.expected)) {
          return reject('verify-qa', invalid, read('qa.log'));
        }
      } else {
        put('qa.log', response);
        const block = readBlock(c, 'qa', artifact);
        if (block) return reject('harness_blocked', block.summary, '', true);
        const decision = qaDecision(response);
        verdict = decision.decision;
        if (decision.problem) {
          const correction = correctionEnabled && qaVerdictCorrection(response);
          if (!correction) return reject('verify-qa', invalid, response);
          if (!unchanged(c, a)) return changed();
          checkEvidence();
          atomicWrite(join(qaDir, qaAnswer), response);
          a.qaCorrection = { ...correction, digest: evidenceDigest(response) };
          return progress('qa_correction', { passed: false, correct: true });
        }
        // Also honor evidence staged by older versions (only for split probes).
        if (a.auditQaEvidence ?? a.qaEvidence) checkEvidence();
      }
      const result = correction ? { status: EXIT.pass, output: '' } : call('qa-verify', 'qa.log', {
        QA_VERDICT: verdict, HARNESS_ARTIFACT: corrected ? join(qaDir, qaAnswer) : artifact,
      }, 'verify-qa');
      if (!unchanged(c, a)) return changed();
      if (result.status === EXIT.reject) return reject('verify-qa', `QA verification hook vetoed the candidate (${verdict}).`, read('qa.log'));
      const override = !qaDecision(result.output, ['VERDICT: PASS']).problem;
      if (verdict === 'VERDICT: FAIL' && (correction || !override)) return reject('verify-qa', 'QA rejected the candidate (VERDICT: FAIL).', read('qa.log'));
      return progress('qa_verified', { passed: true, ...noCorrection });
    }
    case 'deliver':
    case 'deliver-integrated': {
      const integrated = c.step === 'deliver-integrated';
      requireThat(!integrated || c.config.deliverIntegrated, 'deliver-integrated requires DELIVER_INTEGRATED=true');
      if (correction && a.phase === 'landed') return emit({ commit: a.commit });
      requirePhase(a, integrated ? 'integrated' : 'qa_verified');
      try {
        requireThat(unchanged(c, a), 'Checkout changed after QA', EXIT.reject);
        if (a.delivered) {
          // Nothing to publish: QA verified the issue on the base itself.
          a.commit = a.delivered.commit;
          return progress('landed', { commit: a.commit });
        }
        if (!correction && (c.config.deliverIntegrated || lstat(join(c.config.lanePath, 'hooks', 'deliver.sh')))) {
          // Overrides own the remote idempotency, base race and landing check.
          // They may have to resume activation after already moving the base.
          // Unlike pr-ci, a custom hook may have no push journal of its own.
          writeJson(join(c.runState, 'custom-delivery-started'), { attempt: id });
          const result = hook(c, 'deliver', { required: c.config.deliverIntegrated, env: integrated
            ? { ...hookEnv(), TMPDIR: tmp(), APPROVED_ATTEMPT_DIR: a.approvedAttemptDir }
            : { ...hookEnv(), TMPDIR: tmp() } });
          append('ci.log', result.log);
          requireThat(result.status === 0, 'Custom delivery did not pass', result.status);
          a.commit = finalLine(result.output);
          requireThat(oid.test(a.commit), 'Custom delivery must return a confirmed commit on the final stdout line', EXIT.unavailable);
        } else {
          const evidence = a.inlineEvidence ? `Candidate \`${a.candidate}\`: ${a.inlineEvidence}` : undefined;
          const receipt = join(c.runState, 'cli-correction-landing.json');
          const intent = { candidate: a.candidate, branch: branchCI ? `${c.branch}-${a.candidate}` : c.branch, base: a.base };
          if (correction) writeJson(receipt, intent);
          a.commit = land(c, a.candidate, a.base, message => append('ci.log', message), undefined, evidence, id);
          if (correction) writeJson(receipt, { ...intent, commit: a.commit });
        }
        return progress('landed', { commit: a.commit });
      } catch (error) {
        append('ci.log', `\n${error.message}\n`);
        if (error instanceof KitError) {
          if (error instanceof RepeatedBuildkiteFailure) return reject(repeatedBuildkiteStage, error.message, read('ci.log'), true);
          if (error.status === EXIT.reject) return reject('deliver', error.message, read('ci.log'));
          if (error.status === EXIT.baseMoved) { progress('base_moved', { base_moved: true }); return EXIT.baseMoved; }
        }
        throw error;
      }
    }
    default: throw new KitError(EXIT.usage, 'Unknown attempt operation');
  }
}
