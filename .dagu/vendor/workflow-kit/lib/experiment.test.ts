import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { notifyRun } from './delivery.mjs';
import { experiment } from './experiment.mjs';
import { checked, run } from './runtime.mjs';
import { readStagedNotice, stubT3 } from '../test/fixtures/t3-notice.js';

vi.mock(import('./runtime.mjs'), async importOriginal => {
  const runtime = await importOriginal();
  return { ...runtime, checked: vi.fn(runtime.checked), run: vi.fn(runtime.run) };
});

const runtime = await vi.importActual<typeof import('./runtime.mjs')>('./runtime.mjs');
const dag = 'example-experiment';
const issue = '42';
const runId = 'incident';
let root: string;
let lane: string;
let runState: string;
let review: string;
let labels: { name: string }[];

function file(path: string, value: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, value);
}

function read(name: string) {
  return JSON.parse(readFileSync(join(runState, name), 'utf8'));
}

function command(step: string, ...args: string[]) {
  return experiment([step, '--lane', lane, '--run-id', runId, '--issue', issue, ...args]);
}

function prepare(verdict: string, reviewVerdict = 'PASS', phase = 'offline_checked') {
  const report = `VERDICT: ${verdict}\nSummary: Offline checks completed.\n\nEvidence.\n`;
  const digest = createHash('sha256').update(report).digest('hex');
  const path = join(root, '.dagu', 'worktrees', `experiment-${issue}-${runId}`);
  mkdirSync(path, { recursive: true });
  file(join(runState, 'reservation.json'), JSON.stringify({ issue, path,
    branch: `example/experiment-${issue}-${runId}`, checkout: 'standalone' }));
  file(join(runState, '../../reservations', issue), `${runId}\n`);
  mkdirSync(join(runState, '../../pi', runId, 'runner'), { recursive: true });
  file(join(runState, 'prepared.json'), JSON.stringify({ base_commit: 'a'.repeat(40) }));
  file(join(runState, 'experiment.json'), JSON.stringify({ phase, digest, verdict }));
  file(join(runState, 'report.md'), report);
  file(join(runState, 'review', 'report.md'), report);
  file(review, `VERDICT: ${reviewVerdict}\n`);
}

function expectRca(kind: string, stage: string, releasable: boolean) {
  expect(read(`rca-${kind}.json`)).toMatchObject({ dag, issue, runId, stage, releasable,
    detail: expect.stringContaining(`Run artifacts: ${runState}`) });
  expect(run).toHaveBeenCalledWith('test-dagu', ['--context', 'local', 'enqueue', 'dag-rca', '--params',
    `LANE=example DAG=${dag} RUN_ID=${runId} ISSUE=${issue} KIND=${kind}`]);
  expect(run).not.toHaveBeenCalledWith(process.execPath, expect.arrayContaining(['notify']), expect.any(Object));
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'experiment-test-'));
  lane = join(root, '.dagu', 'lane.env');
  runState = join(root, '.dagu', 'state', 'experiment', 'runs', runId);
  review = join(root, 'review.stdout');
  labels = [{ name: 'experiment' }];
  const dags = join(root, 'dags');
  file(lane, `LANE_NAME=example\nREPO_ROOT=${root}\nGH_REPO=owner/example\n`);
  file(join(dags, 'dag-rca.yaml'), 'steps: []\n');
  vi.stubEnv('DAGU_DAGS_DIR', dags);
  vi.stubEnv('DAGU_BIN', 'test-dagu');
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.mocked(checked).mockImplementation((program, args, failure, options) => {
    if (program !== 'gh') return runtime.checked(program, args, failure, options);
    const command = args.slice(0, 2).join(' ');
    switch (command) {
      case 'api user': return '{"login":"bot"}';
      case 'api --paginate': return '[[]]';
      case 'issue view': return JSON.stringify({ labels, state: 'OPEN' });
      case 'issue edit':
        expect(read('escalation-hold.json')).toBe(!labels.some(label => label.name === 'blocked'));
        labels.push({ name: 'blocked' });
        return '';
      case 'issue comment':
      case 'issue close': return '';
      default: throw new Error(`Unexpected GitHub command: ${args.join(' ')}`);
    }
  });
  vi.mocked(run).mockImplementation((program, args, options) => {
    if (program === 'test-dagu' || program === process.execPath) {
      return { status: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), pid: 0, output: [], signal: null };
    }
    return runtime.run(program, args, options);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe('experiment RCA intake', () => {
  it('publishes and closes an approved FAIL without blocking or notifying', () => {
    prepare('FAIL');
    command('decide', '--artifact', review);
    expect(console.log).toHaveBeenCalledWith('{"verdict":"FAIL"}');
    expect(read('experiment.json')).toMatchObject({ phase: 'approved', verdict: 'FAIL' });
    command('publish');
    command('notify');
    expect(read('experiment.json')).toMatchObject({ phase: 'published', verdict: 'FAIL' });
    expect(checked).toHaveBeenCalledWith('gh', expect.arrayContaining(['issue', 'comment']),
      expect.any(Number), expect.objectContaining({ input: expect.stringContaining('Experiment verdict: **FAIL**') }));
    expect(checked).toHaveBeenCalledWith('gh', expect.arrayContaining(['issue', 'close']), expect.any(Number), expect.any(Object));
    expect(checked).not.toHaveBeenCalledWith('gh', expect.arrayContaining(['issue', 'edit']), expect.any(Number), expect.any(Object));
    expect(run).not.toHaveBeenCalledWith('test-dagu', expect.any(Array), expect.any(Object));
    expect(run).not.toHaveBeenCalledWith(process.execPath, expect.arrayContaining(['notify']), expect.any(Object));
  });

  it('retries a required PASS notice without repeating publication or filing an issue', () => {
    const t3 = stubT3(root);
    t3.installStage();
    for (const [name, value] of Object.entries(t3.env)) vi.stubEnv(name, value);
    vi.mocked(run).mockImplementation(runtime.run);
    prepare('PASS');
    command('decide', '--artifact', review);
    command('publish');
    vi.stubEnv('T3_START_FAIL', '1');
    expect(() => command('notify')).toThrow('notification FAILED');
    expect(read('experiment.json').notified).toBeUndefined();
    vi.stubEnv('T3_START_FAIL', '0');
    command('notify');
    command('notify');
    expect(read('experiment.json').notified).toBe(true);
    const [failed, started] = t3.calls();
    expect(t3.calls()).toEqual([failed, failed]);
    expect(started.args).toContain('--json');
    expect(started.args[started.args.indexOf('--provider') + 1]).toBe('claudeAgent');
    const { brief, attachment } = readStagedNotice(started.body);
    expect(brief).toContain('Target: research\n');
    expect(brief).toContain('Approval: none\n');
    expect(brief).toContain('Do not file an issue or make changes.');
    expect(attachment).toContain('Operator decision: whether to file an implementation issue.');
    expect(vi.mocked(checked).mock.calls.filter(([bin, args]) => bin === 'gh' && args[0] === 'issue')
      .map(([, args]) => args[1])).toEqual(['comment', 'view', 'close']);
  });

  it('routes approved INCONCLUSIVE to RCA with a workflow-owned hold', () => {
    prepare('INCONCLUSIVE');
    command('decide', '--artifact', review);
    expect(console.log).toHaveBeenCalledWith('{"verdict":"INCONCLUSIVE"}');
    expect(read('experiment.json')).toMatchObject({ phase: 'inconclusive', step: 'inconclusive',
      reason: 'Approved INCONCLUSIVE experiment routed to RCA' });
    command('escalate');
    expect(read('escalation-hold.json')).toBe(true);
    expectRca('experiment_inconclusive', 'inconclusive', true);
  });

  it('rejects direct publication of a previously approved INCONCLUSIVE', () => {
    prepare('INCONCLUSIVE', 'PASS', 'approved');
    expect(() => command('publish')).toThrow('Only PASS and FAIL experiment reports can be published');
    expect(checked).not.toHaveBeenCalled();
  });

  it('routes a rejected experiment to RCA and preserves an existing hold', () => {
    labels.push({ name: 'blocked' });
    prepare('PASS', 'FAIL evidence');
    command('decide', '--artifact', review);
    expect(console.log).toHaveBeenCalledWith('{"status":"rejected","verdict":"exhausted"}');
    command('escalate');
    expect(read('escalation-hold.json')).toBe(false);
    expectRca('experiment_escalation', 'independent review', false);
  });

  it.each(['extra stdout\nVERDICT: PASS\n', 'VERDICT: FAIL\nVERDICT: PASS\n', 'APPROVE PASS\n'])('rejects malformed automatic review %j', output => {
    prepare('FAIL');
    file(review, output);
    command('decide', '--artifact', review);
    expect(read('experiment.json').phase).toBe('rejected');
    expect(() => command('publish')).toThrow('cannot publish');
    expect(checked).not.toHaveBeenCalled();
  });

  it('rejects altered staged bytes after independent approval', () => {
    prepare('FAIL');
    const staged = join(runState, 'review/report.md');
    file(staged, `${readFileSync(staged, 'utf8')}\n`);
    expect(() => command('decide', '--artifact', review)).toThrow('Staged report changed');
    expect(checked).not.toHaveBeenCalled();
  });

  it('keeps the exact-report seal at the live teardown boundary without running a probe', () => {
    file(lane, `LANE_NAME=example\nREPO_ROOT=${root}\nGH_REPO=owner/example\nEXPERIMENT_LIVE_HOST=true\nEXPERIMENT_PROTOCOL=split-v1\n`);
    prepare('PASS');
    const report = 'VERDICT: PASS\nSummary: Teardown verified.\n\nFixture: disposable resource removed.\n';
    const digest = createHash('sha256').update(report).digest('hex');
    file(join(runState, 'report.md'), report);
    file(join(runState, 'review/report.md'), report);
    file(join(runState, 'experiment.json'), JSON.stringify({ phase: 'offline_checked', digest, verdict: 'PASS' }));
    file(review, 'VERDICT: PASS\n');
    command('decide', '--artifact', review);
    expect(read('experiment.json')).toMatchObject({ phase: 'rejected', reason: expect.stringContaining('did not seal') });
    expect(() => command('publish')).toThrow('cannot publish');
    file(join(runState, 'experiment.json'), JSON.stringify({ phase: 'offline_checked', digest, verdict: 'PASS' }));
    file(review, `REPORT SHA256: ${digest}\nVERDICT: PASS\n`);
    command('decide', '--artifact', review);
    expect(read('experiment.json')).toMatchObject({ phase: 'approved', digest });
    // Run the previous pinned handler as a rollback fixture, with no host work.
    const pinned = fileURLToPath(new URL('../../../.dagu/vendor/workflow-kit/cli.mjs', import.meta.url));
    const previous = () => JSON.parse(execFileSync(process.execPath, [pinned, 'experiment', 'decide', '--lane', lane,
      '--run-id', runId, '--issue', issue, '--artifact', review], { encoding: 'utf8' }));
    const reset = () => file(join(runState, 'experiment.json'), JSON.stringify({ phase: 'offline_checked', digest, verdict: 'PASS' }));
    reset();
    file(review, 'VERDICT: PASS\n');
    expect(previous()).toEqual({ status: 'rejected', verdict: 'exhausted' });
    reset();
    file(review, `REPORT SHA256: ${digest}\nVERDICT: PASS\n`);
    expect(previous()).toEqual({ verdict: 'PASS' });
    expect(run).not.toHaveBeenCalledWith('bash', expect.any(Array), expect.any(Object));
    expect(checked).not.toHaveBeenCalled();
  });

  it('persists and enqueues an infrastructure handoff before reservation', () => {
    command('infrastructure', '--stage', 'reserve:69');
    expectRca('infrastructure', 'reserve:69', false);
    expect(checked).not.toHaveBeenCalled();
  });

  it('defers an incident without notifying when RCA is unregistered', () => {
    rmSync(join(root, 'dags', 'dag-rca.yaml'));
    prepare('INCONCLUSIVE');
    command('decide', '--artifact', review);
    command('escalate');
    expect(run).not.toHaveBeenCalledWith('test-dagu', expect.any(Array), expect.any(Object));
    expect(run).not.toHaveBeenCalledWith(process.execPath, expect.arrayContaining(['notify']), expect.any(Object));
    const dir = join(root, 'dags/.dag-rca/gate/deferred');
    expect(readdirSync(dir).map(name => JSON.parse(readFileSync(join(dir, name), 'utf8')))).toEqual([
      expect.objectContaining({ event: expect.objectContaining({ runId, retry: expect.objectContaining({ kind: 'experiment_inconclusive' }) }) }),
    ]);
    expect(read('escalation-notified.json')).toBe(true);
  });
});

it('honors cause-specific notification state and receipt overrides', () => {
  const stateFile = join(root, 'cause.thread');
  const untrackedStartFile = join(root, 'cause.receipt');
  const c = { config: { root, name: 'example', repo: 'owner/example' }, runId, dag, issue, state: root };
  expect(notifyRun(c, 'incident', 'Root cause', true, { stateFile, untrackedStartFile })).toBe(true);
  expect(run).toHaveBeenCalledWith(process.execPath,
    expect.arrayContaining(['--state-file', stateFile, '--untracked-start-file', untrackedStartFile]), expect.any(Object));
});
