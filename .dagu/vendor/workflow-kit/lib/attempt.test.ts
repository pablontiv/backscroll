import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, onTestFinished, test } from 'vitest';

const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url));
const pinMismatch = 'Candidate KIT_VERSION does not match the trusted pin';
const oldPin = `a4s@${'1'.repeat(40)}`;
const newPin = `a4s@${'2'.repeat(40)}`;

function put(file: string, data: string, mode = 0o644) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, data, { mode });
}
const json = (file: string, data: object) => put(file, JSON.stringify(data));
const getJson = (file: string) => JSON.parse(readFileSync(file, 'utf8'));
const git = (cwd: string, ...args: string[]) => execFileSync('git', [
  '-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
  '-c', 'commit.gpgSign=false', ...args,
], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function replay(changeCandidatePin: boolean) {
  // Repository gates can run these tests under RCA_WORK for unrelated incidents.
  // Only stale-pin evidence supplies the identity for this local fixture.
  const incident = process.env.RCA_WORK
    ? JSON.parse(readFileSync(join(process.env.RCA_WORK, 'evidence.json'), 'utf8'))
    : undefined;
  const evidence = incident?.stage === 'gate' && incident.issue?.url &&
    incident.excerpts?.some((excerpt: string) => excerpt.includes(pinMismatch))
    ? incident : undefined;
  const runId = evidence?.current.runId ?? 'fixture-run';
  const issue = evidence ? new URL(evidence.issue.url).pathname.split('/').at(-1) : '1';
  const scratch = mkdtempSync(join(tmpdir(), 'attempt-base-pin-'));
  const root = join(scratch, 'origin');
  const path = join(root, '.dagu', 'worktrees', `issue-${issue}-${runId}`);
  const branch = `fixture/issue-${issue}-${runId}`;
  const state = join(scratch, 'state');
  const runState = join(state, 'runs', runId);
  const attemptDir = join(runState, 'attempts', 'revalidate');
  const lane = join(scratch, 'frozen-lane.env');
  const vendor = '.dagu/vendor/workflow-kit';
  const step = (name: string) => spawnSync(process.execPath, [cli, 'attempt', name,
    '--lane', lane, '--run-id', runId, '--issue', issue, '--attempt-id', 'revalidate',
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  function installPin(pin: string) {
    put(join(root, '.dagu/lane.env'), `KIT_VERSION=${pin}\n`);
    put(join(root, vendor, 'VERSION'), `${pin}\n`);
    put(join(root, vendor, 'SHA256SUMS'), execFileSync('sha256sum', ['VERSION', 'cli.mjs', 'bin/pi']
      .map(file => `${vendor}/${file}`), { cwd: root, encoding: 'utf8' }));
  }
  try {
    mkdirSync(root);
    git(root, 'init', '-q', '-b', 'main');
    put(join(root, vendor, 'cli.mjs'), '');
    put(join(root, vendor, 'bin/pi'), '#!/usr/bin/env bash\n', 0o755);
    put(join(root, '.dagu/hooks/gate-code.sh'), '#!/usr/bin/env bash\n');
    installPin(oldPin);
    git(root, 'add', '.dagu');
    git(root, 'commit', '-qm', 'original base');
    const original = git(root, 'rev-parse', 'HEAD');
    git(root, 'clone', '-q', '--', root, path);
    git(path, 'config', 'user.name', 'Fixture');
    git(path, 'config', 'user.email', 'fixture@example.invalid');
    git(path, 'config', 'commit.gpgSign', 'false');
    git(path, 'switch', '-qc', branch);
    put(join(path, '.dagu/candidate.txt'), 'unrelated workflow change\n');
    git(path, 'add', '.dagu/candidate.txt');
    git(path, 'commit', '-qm', 'approved candidate');

    installPin(newPin);
    git(root, 'add', '.dagu/lane.env', vendor);
    git(root, 'commit', '-qm', 'advance base with vendor update');
    const advanced = git(root, 'rev-parse', 'HEAD');
    if (changeCandidatePin) {
      git(path, 'fetch', '-q', 'origin', 'main');
      git(path, 'rebase', advanced);
      put(join(path, '.dagu/lane.env'), `KIT_VERSION=${oldPin}\n`);
      git(path, 'commit', '-qam', 'attempted pin-only change');
    }
    put(lane, `LANE_NAME=fixture\nREPO_ROOT=${root}\nSTATE_DIR=${state}\nGH_REPO=fixture/lane\nKIT_VERSION=${oldPin}\n`);
    json(join(runState, 'reservation.json'), { issue, path, branch, checkout: 'standalone' });
    json(join(runState, 'prepared.json'), { base_commit: original });
    json(join(runState, 'attempt-ledger.json'), { count: 3, revalidate: true, models: {} });
    put(join(state, 'reservations', issue), runId);
    const begin = step('begin');
    expect(begin.status, begin.stderr).toBe(0);
    expect(JSON.parse(begin.stdout)).toMatchObject({ implement: false, validate: true, count: 3 });
    for (const name of ['verify-impl', 'inspect', 'install']) {
      const result = step(name);
      expect(result.status, result.stderr).toBe(0);
    }
    const inspected = JSON.parse(readFileSync(join(attemptDir, 'state.json'), 'utf8'));
    expect(inspected).toMatchObject({ base: advanced, kit: { vendor: false } });
    expect(git(path, 'merge-base', 'HEAD', advanced)).toBe(advanced);

    const gate = step('gate');
    return { status: gate.status, log: readFileSync(join(attemptDir, 'gate.log'), 'utf8') + gate.stderr };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

test('an unchanged candidate inherits the trusted pin of the new base during revalidation', () => {
  const gate = replay(false);
  expect(gate.status, gate.log).toBe(0);
});

test('a candidate pin edit without a re-vendor is still rejected against the base pin', () => {
  const gate = replay(true);
  expect(gate.status, gate.log).toBe(10);
  expect(gate.log).toContain(pinMismatch);
});

function integratedFixture({ flag, contained = true, different = false, checkExit = 0, deliveryExit = 0 }: {
  flag?: boolean; contained?: boolean; different?: boolean; checkExit?: number; deliveryExit?: number;
} = {}) {
  const scratch = mkdtempSync(join(tmpdir(), 'attempt-integrated-'));
  onTestFinished(() => rmSync(scratch, { recursive: true, force: true }));
  const root = join(scratch, 'origin');
  const path = join(root, '.dagu/worktrees/issue-1-run');
  const state = join(scratch, 'state');
  const runState = join(state, 'runs/run');
  const priorDir = join(runState, 'attempts/prior');
  const attemptDir = join(runState, 'attempts/resume');
  const ledgerFile = join(runState, 'attempt-ledger.json');
  const lanePath = join(scratch, 'frozen');
  const lane = join(lanePath, 'lane.env');
  const deliverHook = join(lanePath, 'hooks/deliver.sh');
  const callsFile = join(scratch, 'hook-calls');
  const branch = 'fixture/issue-1-run';
  const step = (name: string, id = 'resume', args: string[] = []) => spawnSync(process.execPath, [cli, 'attempt', name,
    '--lane', lane, '--run-id', 'run', '--issue', '1', '--attempt-id', id, ...args,
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const run = (name: string, status = 0, id = 'resume', args: string[] = []) => {
    const result = step(name, id, args);
    expect(result.status, `${name}: ${result.stderr}`).toBe(status);
    return result.stdout ? JSON.parse(result.stdout) : undefined;
  };

  mkdirSync(root);
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'commit', '-qm', 'original base', '--allow-empty');
  const original = git(root, 'rev-parse', 'HEAD');
  git(root, 'clone', '-q', '--', root, path);
  git(path, 'config', 'user.name', 'Fixture');
  git(path, 'config', 'user.email', 'fixture@example.invalid');
  git(path, 'config', 'commit.gpgSign', 'false');
  git(path, 'switch', '-qc', branch);
  put(join(path, 'candidate.txt'), 'candidate\n');
  git(path, 'add', 'candidate.txt');
  git(path, 'commit', '-qm', 'candidate');
  const candidate = git(path, 'rev-parse', 'HEAD');
  put(lane, `LANE_NAME=fixture\nREPO_ROOT=${root}\nSTATE_DIR=${state}\nLANE_PATH=${lanePath}\nGH_REPO=fixture/lane\nHOOK_CALLS=${callsFile}\n`
    + (flag === undefined ? '' : `DELIVER_INTEGRATED=${flag}\n`));
  put(callsFile, '');
  put(deliverHook, `#!/usr/bin/env bash
set -eu
[[ $1 == "$HOOK_PHASE" ]] || exit 69
printf '%s|%s|%s|%s\n' "$1" "$CANDIDATE" "$VALIDATED_BASE" "\${APPROVED_ATTEMPT_DIR:-}" >> "$HOOK_CALLS"
case "$1" in
  deliver)
    if [[ $ATTEMPT_ID == prior ]]; then
      printf '%s\n%s\n' "$CANDIDATE" "$VALIDATED_BASE" > "$ATTEMPT_DIR/approval"
      exit 11
    fi
    printf '%s\n' "$CANDIDATE"
    ;;
  check-integrated|deliver-integrated)
    [[ $(printf '%s\n%s' "$CANDIDATE" "$VALIDATED_BASE") == "$(< "$APPROVED_ATTEMPT_DIR/approval")" ]] || exit 69
    if [[ $1 == check-integrated ]]; then exit ${checkExit}; fi
    printf '%s\n' "$CANDIDATE"
    exit ${deliveryExit}
    ;;
  *) exit 69 ;;
esac
`);
  put(join(lanePath, 'hooks/gate-code.sh'), 'printf "ran code gate\\n"\n');
  json(join(runState, 'reservation.json'), { issue: '1', path, branch, checkout: 'standalone' });
  json(join(runState, 'prepared.json'), { base_commit: original });
  json(join(runState, 'issue.json'), { body: 'fixture' });
  json(ledgerFile, { active: 'prior', count: 0, revalidate: false });
  json(join(priorDir, 'state.json'), { phase: 'qa_verified', begin: { implement: true }, candidate, base: original });
  put(join(state, 'reservations/1'), 'run');
  mkdirSync(join(state, 'pi/run/qa'), { recursive: true });
  expect(run('deliver', 11, 'prior')).toEqual({ base_moved: true });
  expect(run('finish', 0, 'prior')).toMatchObject({ outcome: 'retry', count: 1, stage: 'base_moved' });
  if (different) {
    put(join(path, 'candidate.txt'), 'different candidate\n');
    git(path, 'commit', '-qam', 'different candidate');
  }
  if (contained) {
    git(root, 'fetch', '-q', path, branch);
    git(root, 'merge', '--ff-only', 'FETCH_HEAD');
  }
  git(root, 'commit', '-qm', 'advance base', '--allow-empty');
  const advanced = git(root, 'rev-parse', 'HEAD');
  expect(run('begin')).toMatchObject({ implement: false, validate: true, count: 1 });
  run('verify-impl');
  return { run, path, candidate, original, advanced, priorDir, deliverHook,
    calls: () => readFileSync(callsFile, 'utf8').trimEnd().split('\n').map(line => line.split('|')),
    ledger: () => getJson(ledgerFile),
    phase: () => getJson(join(attemptDir, 'state.json')).phase,
    gateLog: () => readFileSync(join(attemptDir, 'gate.log'), 'utf8'),
    qaArtifact: join(scratch, 'qa.txt'),
  };
}

test('opt-in resumes an approved integrated candidate without another validation or attempt', () => {
  const f = integratedFixture({ flag: true });
  expect(f.run('inspect')).toEqual({ valid: false, mode: 'integrated' });
  expect(f.run('deliver-integrated')).toEqual({ commit: f.candidate });
  expect(f.run('finish')).toMatchObject({ outcome: 'pass', count: 1, commit: f.candidate });
  expect(f.calls()).toEqual([
    ['deliver', f.candidate, f.original, ''],
    ['check-integrated', f.candidate, f.original, f.priorDir],
    ['deliver-integrated', f.candidate, f.original, f.priorDir],
  ]);
});

test.each(['inspect', 'deliver-integrated'])('%s rejects an integrated attempt on hook exit 10', step => {
  const f = integratedFixture({ flag: true, checkExit: step === 'inspect' ? 10 : 0, deliveryExit: 10 });
  if (step !== 'inspect') f.run('inspect');
  expect(f.run(step, 10)).toMatchObject({ mode: 'rejected' });
  expect(f.run('finish')).toMatchObject({ outcome: 'retry', count: 1, stage: step === 'inspect' ? 'inspect' : 'deliver' });
});

test.each(['inspect', 'deliver-integrated'])('%s preserves hook infrastructure exit without finishing or charging', step => {
  const f = integratedFixture({ flag: true, checkExit: step === 'inspect' ? 75 : 0, deliveryExit: 75 });
  if (step !== 'inspect') f.run('inspect');
  const before = f.ledger();
  expect(f.run(step, 75)).toBeUndefined();
  expect(f.ledger()).toEqual(before);
  expect(f.phase()).toBe(step === 'inspect' ? 'impl_verified' : 'integrated');
});

test('integrated delivery requires its hook even after a successful approval check', () => {
  const f = integratedFixture({ flag: true });
  f.run('inspect');
  rmSync(f.deliverHook);
  expect(f.run('deliver-integrated', 69)).toBeUndefined();
  expect(f.phase()).toBe('integrated');
});

test('a different candidate already in the base cannot resume the prior approval', () => {
  const f = integratedFixture({ flag: true, different: true });
  expect(f.run('inspect', 10)).toMatchObject({ mode: 'rejected' });
  expect(f.calls().map(([phase]) => phase)).toEqual(['deliver']);
});

test.each([undefined, false])('DELIVER_INTEGRATED=%s does not check approval even when the candidate is contained', flag => {
  const f = integratedFixture({ flag });
  expect(f.run('inspect', 10)).toMatchObject({ valid: false, mode: 'rejected' });
  expect(f.calls().map(([phase]) => phase)).toEqual(['deliver']);
});

test.each([
  { flag: undefined, different: false },
  { flag: false, different: false },
  { flag: true, different: false },
  { flag: true, different: true },
])('rebase, gate and deliver normally when not contained (flag=$flag, different candidate=$different)', ({ flag, different }) => {
  const f = integratedFixture({ flag, different, contained: false });
  const beforeRebase = git(f.path, 'rev-parse', 'HEAD');
  expect(f.run('inspect')).toEqual({ valid: true, mode: 'candidate', touches_code: true, touches_dagu: false });
  const rebased = git(f.path, 'rev-parse', 'HEAD');
  expect(rebased).not.toBe(beforeRebase);
  expect(git(f.path, 'merge-base', 'HEAD', f.advanced)).toBe(f.advanced);
  expect(git(f.path, 'show', 'HEAD:candidate.txt')).toBe(different ? 'different candidate' : 'candidate');
  f.run('install');
  f.run('gate');
  expect(f.gateLog()).toContain('ran code gate');
  f.run('experiment');
  put(f.qaArtifact, 'VERDICT: PASS\n');
  f.run('verify-qa', 0, 'resume', ['--artifact', f.qaArtifact]);
  expect(f.run('deliver')).toEqual({ commit: rebased });
  expect(f.run('finish')).toMatchObject({ outcome: 'pass', count: 1 });
  expect(f.calls()).toEqual([
    ['deliver', f.candidate, f.original, ''],
    ['deliver', rebased, f.advanced, ''],
  ]);
});
