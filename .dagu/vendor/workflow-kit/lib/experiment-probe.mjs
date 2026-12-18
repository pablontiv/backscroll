import { closeSync, copyFileSync, mkdirSync, mkdtempSync, openSync, readSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readBytes, readJson, writeJson } from './lane.mjs';
import { atomicWrite, directory, EXIT, identifier, KitError, lstat, requireThat, run, withTemporaryDaguHome } from './runtime.mjs';
import { evidenceDigest, matchesEvidence } from './review.mjs';

const scripts = ['experiment.sh', 'fixture.sh'];
const scriptLimit = 64 * 1024;
const logLimit = 128 * 1024;
const rounds = ['original', 'repair'];
export const probeQaFiles = ['experiment-evidence.json', ...rounds.flatMap(name =>
  [`experiment-${name}.log`, ...scripts.map(script => `experiment-${name}-${script}`)])];
const evidenceDir = dir => join(dir, 'experiment-evidence');
export const reuseFile = 'reusable-probe.json';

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
  for (const name of rounds) {
    const round = join(root, name);
    if (!lstat(round)) continue;
    runs[name] = { ...readJson(join(round, 'inputs.json')), phases: readJson(join(round, 'phases.json')) ?? [],
      result: readJson(join(round, 'result.json')) ?? null };
    for (const script of scripts) {
      const path = join(round, script);
      const bytes = lstat(path) ? readBytes(path, scriptLimit) : undefined;
      const input = runs[name].scripts?.[script];
      if (input) requireThat(bytes ? matchesEvidence(bytes, input.sha256) : !input.sha256,
        'Retained experiment snapshot changed', EXIT.unavailable);
      if (bytes) files[`experiment-${name}-${script}`] = bytes;
    }
    if (lstat(join(round, 'execution.log'))) files[`experiment-${name}.log`] = logPreview(join(round, 'execution.log'));
  }
  const final = runs.repair ? 'repair' : runs.original ? 'original' : null;
  const changed = runs.original && runs.repair ? Object.fromEntries(scripts.map(script => {
    const before = runs.original.scripts?.[script];
    const after = runs.repair.scripts?.[script];
    const comparable = before && after && ![before.state, after.state].includes('invalid');
    return [script, comparable ? before.state !== after.state || before.sha256 !== after.sha256 : null];
  })) : null;
  files['experiment-evidence.json'] = `${JSON.stringify({ version: 1, final, changed, runs }, null, 2)}\n`;
  const log = Object.keys(runs).map(name => `==> ${name}: ${runs[name].result?.summary ?? 'incomplete'}\n${files[`experiment-${name}.log`] ?? ''}`).join('\n');
  return { files, log };
}

export function stageProbeAuthor(c, author, revalidate) {
  for (const name of [...scripts, 'experiment.log']) rmSync(join(author, name), { force: true });
  const reuse = revalidate && readJson(join(c.runState, reuseFile));
  if (!reuse) return 'author';
  // Store only the run-owned attempt ID and round, never a session path.
  requireThat(typeof reuse.id === 'string' && identifier.test(reuse.id) && rounds.includes(reuse.round), 'Invalid reusable experiment pointer', EXIT.unavailable);
  const round = join(c.runState, 'attempts', reuse.id, 'experiment-evidence', reuse.round);
  const result = readJson(join(round, 'result.json'));
  requireThat(result?.outcome === 'pass', 'Reusable experiment did not pass', EXIT.unavailable);
  const inputs = readJson(join(round, 'inputs.json'));
  for (const name of scripts) {
    const bytes = readBytes(join(round, name), scriptLimit);
    requireThat(matchesEvidence(bytes, inputs?.scripts[name]?.sha256), 'Reusable experiment snapshot changed', EXIT.unavailable);
    atomicWrite(join(author, name), bytes);
  }
  return 'reuse';
}

export function executeProbe({ c, dir, retry, author, repairEnabled, readBlock }) {
  requireThat(!c.config.experimentLiveHost, 'Split inline experiments do not run live-host probes', EXIT.usage);
  const root = evidenceDir(dir);
  directory(root, { create: true });
  const round = join(root, retry ? 'repair' : 'original');
  const resultFile = join(round, 'result.json');
  const original = join(root, 'original');
  if (retry) requireThat(repairEnabled && readJson(join(original, 'result.json'))?.outcome === 'repair', 'No fixture repair authorized');
  if (lstat(round)) return readJson(resultFile) ?? {
    outcome: 'infrastructure', status: EXIT.unavailable, summary: 'Experiment execution interrupted; retained partial evidence',
  };
  mkdirSync(round, { mode: 0o700 });
  const phases = [];
  let fd;
  let result;
  /** @param {string} outcome @param {string} summary @param {number} [status] */
  const finish = (outcome, summary, status = EXIT.reject) => ({ outcome, summary, status, phases });
  const badFixture = summary => finish(!retry && repairEnabled ? 'repair' : 'invalid', summary);
  try {
    const inputs = Object.fromEntries(scripts.map(name => [name, retainScript(author, round, name)]));
    writeJson(join(round, 'inputs.json'), { scripts: inputs });
    fd = openSync(join(round, 'execution.log'), 'wx', 0o600);
    const block = readBlock();
    if (block) result = finish('blocked', block.summary);
    else if (retry) {
      const initial = readJson(join(original, 'inputs.json')).scripts;
      if (inputs['experiment.sh'].sha256 !== initial['experiment.sh'].sha256 || inputs['experiment.sh'].state !== 'present') {
        result = finish('invalid', 'Fixture repair changed or removed the original assertion; nothing was rerun.');
      } else if (inputs['fixture.sh'].sha256 === initial['fixture.sh'].sha256 && inputs['fixture.sh'].state === initial['fixture.sh'].state) {
        result = finish('invalid', 'Fixture repair left the fixture unchanged; nothing was rerun.');
      }
    }
    if (!result) result = execute(inputs);
  } catch (error) {
    const status = [EXIT.transient, EXIT.deadline].includes(error.status) ? error.status : EXIT.unavailable;
    result = finish('infrastructure', 'Experiment could not complete; see private execution evidence.', status);
    if (fd !== undefined) writeFileSync(fd, `${error.message}\n`);
  } finally {
    if (fd !== undefined) closeSync(fd);
    if (result) writeJson(resultFile, result);
  }
  return result;

  function execute(inputs) {
    function command(phase, program, args, cwd, env) {
      const record = { phase, exit: null };
      phases.push(record);
      // Persist the pending phase before launch; a killed worker must not
      // accidentally replay an unknown execution as another repair.
      writeJson(join(round, 'phases.json'), phases);
      writeFileSync(fd, `==> ${phase}\n`);
      const { status } = run(program, args, { cwd, env, stdio: ['ignore', fd, fd] });
      record.exit = status;
      writeJson(join(round, 'phases.json'), phases);
      if ([EXIT.unavailable, EXIT.transient, EXIT.deadline, 126, 127].includes(status)) {
        throw new KitError(status, `${phase} could not run (${status})`);
      }
      return status;
    }
    if (inputs['experiment.sh'].state !== 'present') {
      return finish('invalid', 'Missing, empty or invalid assertion.');
    }
    return withTemporaryDaguHome(env => {
      const workspace = mkdtempSync(join(dir, 'probe-'));
      try {
        const data = join(workspace, 'data');
        mkdirSync(data);
        const assertion = join(workspace, 'experiment.sh');
        const fixture = join(workspace, 'fixture.sh');
        copyFileSync(join(round, 'experiment.sh'), assertion);
        const shell = (phase, args, cwd = data, extra = {}) => command(phase, 'bash', ['--noprofile', '--norc', ...args], cwd,
          { ...env, EXPERIMENT_DIR: data, ...extra });
        if (shell('assertion-syntax', ['-n', assertion]) !== 0) return finish('invalid', 'Assertion has invalid shell syntax.');
        if (inputs['fixture.sh'].state !== 'present') return badFixture('Missing, empty or invalid fixture.');
        copyFileSync(join(round, 'fixture.sh'), fixture);
        if (shell('fixture-syntax', ['-n', fixture]) !== 0) return badFixture('Fixture has invalid shell syntax.');
        if (shell('fixture', [fixture]) !== 0) return badFixture('Fixture setup failed before running the assertion.');
        const candidate = join(workspace, 'candidate');
        mkdirSync(candidate);
        requireThat(command('copy-candidate', 'cp', ['-a', '--reflink=auto', '--', `${c.path}/.`, candidate], data, env) === 0,
          'Could not copy validated candidate', EXIT.unavailable);
        copyFileSync(join(round, 'experiment.sh'), assertion);
        const status = shell('assertion', [assertion], candidate, { CANDIDATE_DIR: candidate });
        if (status === EXIT.pass) return finish('pass', 'Experiment assertion passed.', EXIT.pass);
        if (status === EXIT.reject) return finish('candidate', 'Experiment assertion rejected the candidate.');
        return finish('invalid', 'Assertion failed without a candidate verdict.');
      } finally { rmSync(workspace, { recursive: true, force: true }); }
    });
  }
}
