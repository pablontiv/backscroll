import { closeSync, mkdirSync, mkdtempSync, openSync, readSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readBytes, readJson, writeJson } from './lane.mjs';
import { atomicWrite, directory, EXIT, identifier, KitError, lstat, requireThat, run, withTemporaryDaguHome } from './runtime.mjs';
import { evidenceDigest, matchesEvidence } from './review.mjs';

const scripts = ['experiment.sh', 'fixture.sh', 'controls.sh'];
const controls = [['pass', EXIT.pass], ['fail', EXIT.reject]];
// Same limit as the Bash idle watchdog, which only covers agent steps. The
// kit runs these scripts itself, so a wait that never ends would hold the lane.
const idleMinutes = 15;
export const probeInstructions = [
  'Reuse suitable existing checks first: review gate.log and look for existing tests or reviewed fixtures before writing new checks.',
  'Author three Bash scripts in the session directory without executing them (this supersedes any two-script instructions below).',
  'Use experiment.sh for the assertion and fixture.sh for shared setup (even if a no-op).',
  'Use controls.sh, called with pass or fail from a fresh empty subject directory, to prepare independent fixtures exercising the same original criterion.',
  'Controls should differ only as needed to make the behavior satisfy or violate the criterion. Do not copy from or depend on the candidate for control setup.',
  'The workflow runs the same assertion with CANDIDATE_DIR and a fresh EXPERIMENT_DIR for each control and then for the disposable candidate copy. The scripts may use any method, make changes, and repeat checks within those disposable subjects. Clean up any owned resources not removed with the subjects and report unfinished cleanup.',
  'Assert the same behavior on every subject; do not branch on a control label or substitute fixture output for the behavior under test.',
  'Return 0 for pass, 10 for a confirmed mismatch, and 69 or 75 for an unavailable or transient prerequisite.',
  'The passing control must return 0 and the failing control must return 10 before the candidate is run.',
  `Give every wait an exit for failure as well as success: stop with a diagnostic once the awaited state can no longer arrive. A script that prints nothing for ${idleMinutes} minutes is stopped and counts as an invalid probe.`,
  'On repair edit only the files authorized by experiment.log and preserve the original expected behavior.',
].join(' ');
const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url));
const scriptLimit = 64 * 1024;
const logLimit = 128 * 1024;
// A script that reports a missing prerequisite can be its own cause: the
// author gets one repair, and L1 looks at what that does not fix.
const unavailable = [EXIT.unavailable, EXIT.transient, EXIT.deadline, 126, 127];
const rounds = ['original', 'repair'];
export const probeQaFiles = ['experiment-evidence.json', ...rounds.flatMap(name =>
  [`experiment-${name}.log`, ...scripts.map(script => `experiment-${name}-${script}`)])];
const evidenceDir = dir => join(dir, 'experiment-evidence');
export const reuseFile = 'reusable-probe.json';

class UnavailableScript extends KitError {
  constructor(status, message, target) {
    super(status, message);
    this.target = target;
  }
}

class SilentScript extends KitError {
  constructor(phase, target) {
    super(EXIT.malformed, `${phase} was stopped after ${idleMinutes} minutes without output. ` +
      'The last output shows where it was waiting. Make that wait end with a diagnostic when its condition cannot be met.');
    this.target = target;
  }
}

function retainScript(source, round, name) {
  let bytes;
  try { bytes = readBytes(join(source, name), scriptLimit); }
  catch (error) {
    if (error.code === 'ENOENT') return { state: 'missing' };
    if (error.code === 'ELOOP' || error instanceof KitError) return { state: 'invalid' };
    throw error;
  }
  atomicWrite(join(round, name), bytes);
  return { state: bytes.length ? 'present' : 'empty', sha256: evidenceDigest(bytes), bytes: bytes.length };
}

function logPreview(path) {
  const fd = openSync(path, 'r');
  try {
    const bytes = Buffer.alloc(logLimit + 1);
    let size = 0;
    while (size < bytes.length) {
      const count = readSync(fd, bytes, size, bytes.length - size, null);
      if (!count) break;
      size += count;
    }
    return bytes.subarray(0, Math.min(size, logLimit)).toString('utf8') +
      (size > logLimit ? '\n[Preview truncated; complete log retained in attempt evidence.]\n' : '');
  } finally { closeSync(fd); }
}

// Evidence is private, attempt-owned state. Never use this log as an issue
// comment or notice. The paired snapshots and hashes are the script delta.
export function probeEvidence(dir) {
  const root = evidenceDir(dir);
  const files = {};
  const runs = {};
  const issues = [];
  for (const name of rounds) {
    const round = join(root, name);
    if (!lstat(round)) continue;
    const artifacts = {};
    runs[name] = { ...readJson(join(round, 'inputs.json')), phases: readJson(join(round, 'phases.json')) ?? [],
      result: readJson(join(round, 'result.json')) ?? null, artifacts };
    for (const script of scripts) {
      const path = join(round, script);
      const bytes = lstat(path) ? readBytes(path, scriptLimit) : undefined;
      const input = runs[name].scripts?.[script];
      if (runs[name].scripts && (!input || !snapshotMatches(bytes, input))) {
        issues.push(`Retained experiment snapshot changed: ${name}/${script}`);
      } else if (bytes) {
        artifacts[script] = `experiment-${name}-${script}`;
        files[artifacts[script]] = bytes;
      }
    }
    if (lstat(join(round, 'execution.log'))) {
      artifacts.log = `experiment-${name}.log`;
      files[artifacts.log] = logPreview(join(round, 'execution.log'));
    }
  }
  const final = runs.repair ? 'repair' : runs.original ? 'original' : null;
  const changed = runs.original && runs.repair ? Object.fromEntries(scripts.map(script => {
    const before = runs.original.scripts?.[script];
    const after = runs.repair.scripts?.[script];
    const comparable = before && after && ![before.state, after.state].includes('invalid');
    return [script, comparable ? before.state !== after.state || before.sha256 !== after.sha256 : null];
  })) : null;
  files['experiment-evidence.json'] = `${JSON.stringify({ version: 1, final, changed, runs, issues }, null, 2)}\n`;
  const log = [...issues, ...Object.keys(runs).map(name =>
    `==> ${name}: ${runs[name].result?.summary ?? 'incomplete'}\n${files[`experiment-${name}.log`] ?? ''}`)].join('\n');
  return { files, log, issues, assertionChanged: changed?.['experiment.sh'] === true };
}

function snapshotMatches(bytes, input) {
  if (!bytes) return ['missing', 'invalid'].includes(input.state) && input.sha256 === undefined;
  return input.state === (bytes.length ? 'present' : 'empty') && input.bytes === bytes.length && matchesEvidence(bytes, input.sha256);
}

export function stageProbeAuthor(c, author, revalidate, issueDigest) {
  for (const name of [...scripts, 'experiment.log']) rmSync(join(author, name), { force: true });
  const reuse = revalidate && readJson(join(c.runState, reuseFile));
  if (!reuse) return 'author';
  // Store only the run-owned attempt ID and round, never a session path.
  requireThat(typeof reuse.id === 'string' && identifier.test(reuse.id) && rounds.includes(reuse.round), 'Invalid reusable experiment pointer', EXIT.unavailable);
  const round = join(c.runState, 'attempts', reuse.id, 'experiment-evidence', reuse.round);
  const result = readJson(join(round, 'result.json'));
  requireThat(result?.outcome === 'pass', 'Reusable experiment did not pass', EXIT.unavailable);
  const inputs = readJson(join(round, 'inputs.json'));
  // Pre-control evidence cannot validate a new candidate. Author fresh inputs.
  if (inputs?.issueDigest === undefined && !inputs?.scripts?.['controls.sh']) return 'author';
  requireThat(inputs?.issueDigest === issueDigest, 'Reusable experiment criterion changed', EXIT.unavailable);
  const snapshots = scripts.map(name => {
    const bytes = readBytes(join(round, name), scriptLimit);
    const input = inputs.scripts?.[name];
    requireThat(input?.state === 'present' && snapshotMatches(bytes, input), 'Reusable experiment snapshot changed', EXIT.unavailable);
    return /** @type {const} */ ([name, bytes]);
  });
  for (const [name, bytes] of snapshots) atomicWrite(join(author, name), bytes);
  return 'reuse';
}

export function executeProbe({ c, dir, retry, author, issueDigest, repairEnabled, readBlock }) {
  requireThat(!c.config.experimentLiveHost, 'Split inline experiments do not run live-host probes', EXIT.usage);
  const root = evidenceDir(dir);
  directory(root, { create: true });
  const round = join(root, retry ? 'repair' : 'original');
  const resultFile = join(round, 'result.json');
  const original = join(root, 'original');
  const originalResult = retry ? readJson(join(original, 'result.json')) : null;
  if (retry) requireThat(repairEnabled && originalResult?.outcome === 'repair', 'No probe repair authorized');
  if (lstat(round)) {
    const retained = readJson(resultFile);
    if (!retained) return { outcome: 'infrastructure', status: EXIT.unavailable,
      summary: 'Experiment execution interrupted; retained partial evidence' };
    if (['pass', 'candidate'].includes(retained.outcome)) {
      const inputs = readJson(join(round, 'inputs.json'));
      const exits = readJson(join(round, 'phases.json')) ?? [];
      if (inputs?.issueDigest !== issueDigest || !controls.every(([control, exit]) =>
        exits.some(phase => phase.phase === `control-${control}-assertion` && phase.exit === exit))) {
        return { outcome: 'invalid', status: EXIT.malformed, summary: 'Retained experiment verdict lacks valid control evidence.' };
      }
    }
    return retained;
  }
  mkdirSync(round, { mode: 0o700 });
  const phases = [];
  let fd;
  let result;
  /** @param {string} outcome @param {string} summary @param {number} [status] */
  const finish = (outcome, summary, status = EXIT.reject) => ({ outcome, summary, status, phases });
  const badScript = (repairTarget, summary) => !retry && repairEnabled
    ? { ...finish('repair', summary), repairTarget }
    : finish('invalid', summary, EXIT.malformed);
  try {
    const inputs = Object.fromEntries(scripts.map(name => [name, retainScript(author, round, name)]));
    writeJson(join(round, 'inputs.json'), { scripts: inputs, issueDigest });
    fd = openSync(join(round, 'execution.log'), 'wx', 0o600);
    for (const issue of [join(c.runState, 'issue.json'), join(author, 'issue.json')]) {
      requireThat(matchesEvidence(readBytes(issue), issueDigest), 'Original experiment criterion changed or digest is invalid', EXIT.unavailable);
    }
    const snapshots = Object.fromEntries(scripts.filter(name => inputs[name].sha256).map(name => {
      const bytes = readBytes(join(round, name), scriptLimit);
      requireThat(snapshotMatches(bytes, inputs[name]), `Experiment snapshot changed: ${name}`, EXIT.unavailable);
      return [name, bytes];
    }));
    const block = readBlock();
    if (block) result = finish('blocked', block.summary);
    else if (retry) {
      const initial = readJson(join(original, 'inputs.json'));
      requireThat(initial?.issueDigest === issueDigest, 'Original repair criterion changed or digest is invalid', EXIT.unavailable);
      for (const name of scripts) {
        const path = join(original, name);
        requireThat(initial.scripts?.[name] && snapshotMatches(lstat(path) ? readBytes(path, scriptLimit) : undefined, initial.scripts[name]),
          `Original experiment snapshot changed: ${name}`, EXIT.unavailable);
      }
      const changed = scripts.filter(name => inputs[name].sha256 !== initial.scripts[name].sha256 || inputs[name].state !== initial.scripts[name].state);
      const allowed = originalResult.repairTarget === 'assertion' ? ['experiment.sh', 'fixture.sh']
        : originalResult.repairTarget === 'controls' ? ['controls.sh'] : ['fixture.sh'];
      // An unchanged script just runs again: the prerequisite may be back.
      if ((!changed.length && !originalResult.unavailable) || changed.some(name => !allowed.includes(name))) {
        result = badScript(originalResult.repairTarget, 'Repair made no authorized change or changed protected probe inputs; nothing was rerun.');
      }
    }
    if (!result) result = execute(inputs, snapshots);
  } catch (error) {
    const status = [EXIT.transient, EXIT.deadline].includes(error.status) ? error.status : EXIT.unavailable;
    const target = repairEnabled && error instanceof UnavailableScript && error.target;
    result = error instanceof SilentScript ? badScript(error.target, error.message) : target
      ? retry ? finish('invalid', `Still failing after its repair: ${error.message}.`, EXIT.malformed)
        : { ...finish('repair', error.message), repairTarget: target, unavailable: true }
      : finish('infrastructure', 'Experiment could not complete; see private execution evidence.', status);
    if (fd !== undefined) writeFileSync(fd, `${error.message}\n`);
  } finally {
    if (fd !== undefined) closeSync(fd);
    if (result) writeJson(resultFile, result);
  }
  return result;

  function execute(inputs, snapshots) {
    function command(phase, program, args, cwd, env, target = undefined, supervise = false) {
      const record = { phase, exit: null };
      phases.push(record);
      // Persist the pending phase before launch; a killed worker must not
      // accidentally replay an unknown execution as another repair.
      writeJson(join(round, 'phases.json'), phases);
      writeFileSync(fd, `==> ${phase}\n`);
      const snapshot = join(round, `${phase}-processes.txt`);
      const supervised = supervise ? [process.execPath, cli, 'supervise', '--file-output', '--parent-pid', String(process.pid),
        '--snapshot', snapshot, '--idle-ms', String(idleMinutes * 60_000), '--'] : [];
      const [executable, ...argv] = [...supervised, program, ...args];
      const { status } = run(executable, argv, { cwd, env, stdio: ['ignore', fd, fd] });
      record.exit = status;
      writeJson(join(round, 'phases.json'), phases);
      // Only the supervisor's own cut leaves a snapshot; a script may exit 70 too.
      if (supervise && status === EXIT.bashIdle && lstat(snapshot)) throw new SilentScript(phase, target);
      if (unavailable.includes(status)) throw new UnavailableScript(status, `${phase} could not run (${status})`, target);
      return status;
    }
    for (const [script, target] of [['experiment.sh', 'assertion'], ['fixture.sh', 'fixture'], ['controls.sh', 'controls']]) {
      if (inputs[script].state !== 'present') return badScript(target, `Missing, empty or invalid ${script}.`);
      if (command(`${target}-syntax`, 'bash', ['--noprofile', '--norc', '-n', join(round, script)], round, process.env) !== 0) {
        return badScript(target, `${script} has invalid shell syntax.`);
      }
    }
    const verdicts = controls.map(([control, expected]) => ({ control, expected, ...exercise(control) }));
    const setupFailure = verdicts.find(verdict => verdict.failure);
    if (setupFailure) return setupFailure.failure;
    const badControls = verdicts.filter(({ status, expected }) => status !== expected);
    if (badControls.length) return badScript('assertion', `Control verdicts did not validate the assertion: ${badControls.map(
      ({ control, expected, status }) => `${control} expected ${expected}, got ${status}`).join('; ')}.`);
    const { status, failure } = exercise();
    if (failure) return failure;
    if (status === EXIT.pass) return finish('pass', 'Experiment assertion passed.', EXIT.pass);
    if (status === EXIT.reject) return finish('candidate', 'Validated experiment assertion rejected the candidate.');
    return badScript('assertion', 'Assertion failed without a candidate verdict.');

    function exercise(control = undefined) {
      return withTemporaryDaguHome(env => {
        const workspace = mkdtempSync(join(dir, 'probe-'));
        try {
          // Give each subject its own fixture, tool state and module boundary.
          writeFileSync(join(workspace, 'package.json'), '{"type":"commonjs"}\n');
          const data = join(workspace, 'data');
          const subject = join(workspace, 'candidate');
          mkdirSync(data);
          mkdirSync(subject);
          const prefix = control ? `control-${control}-` : '';
          const shell = (phase, args, cwd, target, extra = {}) => command(`${prefix}${phase}`, 'bash', ['--noprofile', '--norc', ...args], cwd,
            { ...env, EXPERIMENT_DIR: data, ...extra }, target, true);
          const fixture = join(workspace, 'fixture.sh');
          writeFileSync(fixture, snapshots['fixture.sh']);
          if (shell('fixture', [fixture], data, 'fixture') !== 0) {
            return { failure: badScript('fixture', 'Fixture setup failed before running the assertion.') };
          }
          if (control) {
            const setup = join(workspace, 'controls.sh');
            writeFileSync(setup, snapshots['controls.sh']);
            if (shell('setup', [setup, control], subject, 'controls', { CANDIDATE_DIR: subject }) !== 0) {
              return { failure: badScript('controls', `Could not prepare the ${control} control.`) };
            }
          } else {
            requireThat(command('copy-candidate', 'cp', ['-a', '--reflink=auto', '--', `${c.path}/.`, subject], data, env) === 0,
              'Could not copy validated candidate', EXIT.unavailable);
          }
          const assertion = join(workspace, 'experiment.sh');
          writeFileSync(assertion, snapshots['experiment.sh']);
          return { status: shell('assertion', [assertion], subject, 'assertion', { CANDIDATE_DIR: subject }) };
        } finally { rmSync(workspace, { recursive: true, force: true }); }
      });
    }
  }
}
