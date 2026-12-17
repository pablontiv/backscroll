import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { commentOnce, gh, issueClose, issueView, notifyRun } from './delivery.mjs';
import { rca } from './rca.mjs';
import { chooseIssue } from './select.mjs';
import { issueHygiene } from './issue-hygiene.mjs';
import { admit, gateDir, previewNotice } from './rca-gate.mjs';

const { create, hygieneGh, enqueue } = vi.hoisted(() => ({ create: vi.fn(), hygieneGh: vi.fn(), enqueue: vi.fn() }));
vi.mock('./runtime.mjs', async importOriginal => {
  const runtime = await importOriginal<typeof import('./runtime.mjs')>();
  return { ...runtime, checked: (...args: Parameters<typeof runtime.checked>) =>
    String(args[1]?.[0]).endsWith('/issue-create.mjs') ? create(...args)
      : args[0] === 'gh' && hygieneGh.getMockImplementation() ? hygieneGh(...args)
        : args[1]?.includes('enqueue') && enqueue.getMockImplementation() ? enqueue(...args) : runtime.checked(...args) };
});

vi.mock('./delivery.mjs', async importOriginal => ({ ...await importOriginal<typeof import('./delivery.mjs')>(),
  commentOnce: vi.fn(), gh: vi.fn(), issueClose: vi.fn(), issueView: vi.fn(), notifyRun: vi.fn() }));

const incident = { dag: 'example', runId: 'incident', issue: '42' };
const issueUrl = 'https://github.com/owner/example/issues/42';
const kind = 'infrastructure';
let root: string, store: string, state: string, work: string, dags: string;

function file(path: string, contents: string, mode?: number) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, contents, { mode });
}

const read = (path: string) => JSON.parse(readFileSync(join(work, path), 'utf8'));
const command = (name: string) => rca([name, '--work', work]);
const runDir = () => join(store, 'example/dag-runs/2026/12/12/dag-run_20261212_140014Z_incident');

function lane(dag: string) {
  const dir = join(root, dag, '.dagu');
  file(join(dir, 'lane.env'), `LANE_NAME=${dag}\nREPO_ROOT=${dirname(dir)}\nGH_REPO=owner/${dag}\n`);
  file(join(dir, `${dag}.yaml`), 'steps: []\n');
  file(join(dir, 'gate.sh'), 'exit 0\n');
  symlinkSync(join(dir, `${dag}.yaml`), join(dags, `${dag}.yaml`));
}

function snapshot(dir: string, runId: string, nodes: object[], attempt = 'a_20261212_140014_825Z_32566b', log?: string) {
  const start = { dagRunId: runId, status: 1, nodes: [], log };
  const end = { ...start, status: 2, nodes };
  file(join(dir, attempt, 'status.jsonl'), `${JSON.stringify(start)}\n${JSON.stringify(end)}\n`);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'rca-test-'));
  store = join(root, 'dag-runs');
  dags = join(root, 'dags');
  mkdirSync(dags);
  lane('example');
  lane('sibling');
  state = join(root, 'example/.dagu/state');
  work = join(root, 'work');
  const dagu = join(root, 'dagu');
  file(dagu, `#!/bin/sh
case "$3:$4" in
  config:*) printf 'DAG runs: %s\\n' "$RCA_TEST_STORE" ;;
  history:*)
    case "$*" in
      *--status*) printf '%s\\n' "$RCA_TEST_ACTIVE" ;;
      *) printf '%s\\n' '[{"dagRunId":"other","status":"failed","startedAt":"2026-12-12T13:00:00Z"},{"dagRunId":"incident","status":"failed","startedAt":"2026-12-12T14:00:00Z"}]' ;;
    esac ;;
  *) exit 1 ;;
esac
`, 0o755);
  for (const [key, value] of Object.entries({ LANE: 'example', DAG: 'example', RUN_ID: 'incident', ISSUE: '42', KIND: kind,
    DAGU_DAGS_DIR: dags, DAGU_BIN: dagu, RCA_TEST_STORE: store, RCA_TEST_ACTIVE: '[]' })) vi.stubEnv(key, value);
  vi.mocked(issueView).mockReturnValue({ number: 42, url: issueUrl, state: 'OPEN', title: 'Fix delivery', body: '', labels: [] });
  vi.mocked(notifyRun).mockReturnValue(true);
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function handoff(stage: string) {
  file(join(state, `runs/incident/rca-${kind}.json`), JSON.stringify({ ...incident, stage, detail: 'Original incident alert' }));
}

describe('deferred RCA reconciliation', () => {
  const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url));
  const deferred = () => join(gateDir(dags), 'deferred');
  const calls = () => readFileSync(join(root, 'enqueue.log'), 'utf8');
  const reconcile = () => spawnSync(process.execPath, [cli, 'rca', 'reconcile'], { encoding: 'utf8' });

  function defer(name: string, runId: string) {
    file(join(deferred(), name), JSON.stringify({
      event: { dag: 'example', runId, issue: 42, retry: { lane: 'example', kind } },
      reason: 'Dagu unavailable',
    }));
  }

  beforeEach(() => {
    vi.stubEnv('PATH', `${root}:${process.env.PATH}`);
    vi.stubEnv('DAGU_EXECUTABLE', undefined);
    vi.stubEnv('RCA_TEST_ROOT', root);
    file(join(root, 'dagu'), `#!/bin/sh
test "$3 $4" = 'enqueue dag-rca' || exit 1
printf '%s\\n' "$6" >> "$RCA_TEST_ROOT/enqueue.log"
case "$6" in
  *"RUN_ID=unavailable "*) echo 'Dagu unavailable' >&2; exit 1 ;;
esac
`, 0o755);
  });

  it.each(['DAGU_BIN', 'DAGU_EXECUTABLE'])('ignores an unresolved %s and drains a deferred incident via PATH', variable => {
    vi.stubEnv('DAGU_BIN', undefined);
    vi.stubEnv(variable, '${' + variable + '}');
    defer('01.json', 'incident');
    const result = reconcile();
    expect(result.status, result.stderr).toBe(0);
    expect(calls()).toContain('RUN_ID=incident');
    expect(readdirSync(deferred())).toEqual([]);
  });

  it('exits non-zero after retrying every deferred incident and retains the failed enqueue', () => {
    defer('01.json', 'unavailable');
    defer('02.json', 'incident');
    const result = reconcile();
    expect(result.status).toBe(75);
    expect(result.stderr).toContain('dag-rca deferred reconciliation (01.json):');
    expect(result.stderr).toContain('Deferred RCA reconciliation failed for 1 incident(s)');
    expect(calls()).toContain('RUN_ID=unavailable');
    expect(calls()).toContain('RUN_ID=incident');
    expect(readdirSync(deferred())).toEqual(['01.json']);
  });
});

function verdict(overrides: Record<string, unknown> = {}) {
  file(join(work, 'verdict.json'), JSON.stringify({ classification: 'transient', summary: 'Connection failed',
    root_cause: 'Gateway rejected the connection', change: 'Queried the gateway for the failed connection',
    replay: 'The gateway returned the same connection error', recurrence: false, owner_repo: null, cause_key: null,
    task_reason: null, ticket_title: '', ticket_body: '', confidence: 0.9, ...overrides }));
}

function failureWithLogs() {
  const stderr = join(root, 'implement.err');
  const stdout = join(root, 'implement.out');
  file(stderr, 'Gateway rejected the connection\n');
  file(stdout, 'Starting the implementation agent\n');
  const stages = `${'completed_setup:0 '.repeat(10)}\nreserve:5 implement:69 land:0\n`;
  handoff(stages);
  snapshot(runDir(), 'incident', [{ step: { name: 'reserve' }, status: 4 },
    { step: { name: 'implement' }, status: 2, stdout, stderr },
    { step: { name: 'land' }, status: 3, error: 'upstream aborted' }], 'a_20261212_140115_265Z_777777');
  snapshot(runDir(), 'incident', [{ step: { name: 'reserve' }, status: 2 }]);
}

describe('RCA collection from Dagu 2.28', () => {
  it('uses the latest recorded attempt and resolves a multiline stage map against numeric node statuses', () => {
    failureWithLogs();
    snapshot(join(dirname(runDir()), 'dag-run_20261212_130014Z_other'), 'other', [
      { step: { name: 'implement' }, status: 2, stderr: join(root, 'pruned-comparison.err') },
    ]);
    command('collect');
    expect(read('evidence.json')).toMatchObject({ stage: 'implement', excerpts: ['Gateway rejected the connection', 'Starting the implementation agent'],
      logFiles: [{ label: 'step stderr', path: join(root, 'implement.err') }, { label: 'step stdout', path: join(root, 'implement.out') }],
      owningRepo: { name: 'example', repo: 'owner/example', root: join(root, 'example'), base: 'main' },
      registeredLanes: { sibling: { repo: 'owner/sibling', root: join(root, 'sibling') } },
      missingIncident: [], history: [{ runId: 'other', gaps: ['missing step stderr', 'missing usable failure logs'] }] });
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('"analyze":"yes"'));
    verdict();
    command('plan');
    expect(read('plan.json')).toMatchObject({ route: 'requeue', verdict: { classification: 'transient' } });
  });

  it('writes a large incident and its sibling history in lines Pi read can page through', () => {
    failureWithLogs();
    const logLine = '診'.repeat(300);
    const stderr = join(root, 'comparison.err');
    const stdout = join(root, 'comparison.out');
    file(stderr, `${logLine}\n${logLine}\n`);
    file(stdout, `${logLine} in stdout\n${logLine} in stdout\n`);
    for (let i = 0; i < 12; i++) {
      const dag = `comparison-${i}`;
      lane(dag);
      snapshot(join(store, dag, 'dag-runs/2026/12/12/dag-run_20261212_130014Z_other'), 'other', [
        { step: { name: 'implement' }, status: 2, error: logLine, stderr, stdout },
      ]);
    }

    command('collect');

    const source = readFileSync(join(work, 'evidence.json'), 'utf8');
    expect(Buffer.byteLength(source)).toBeGreaterThan(50 * 1024);
    expect(Math.max(...source.split('\n').map(line => Buffer.byteLength(line)))).toBeLessThan(50 * 1024);
    expect(read('evidence.json')).toMatchObject({
      excerpts: ['Gateway rejected the connection', 'Starting the implementation agent'],
      siblings: { 'comparison-11': [expect.objectContaining({ runId: 'other', excerpts: [
        logLine, expect.stringContaining(logLine), expect.stringContaining('in stdout'),
      ] }), expect.objectContaining({ runId: 'incident' })] },
    });
  });

  it('bounds a single value whose JSON escapes would exceed the read page', () => {
    failureWithLogs();
    const longLabel = `label ${'\u0000'.repeat(9000)}`;
    vi.mocked(issueView).mockReturnValue({ number: 42, url: issueUrl, state: 'OPEN', title: 'Fix delivery', body: '',
      labels: [{ name: longLabel }, { name: 'blocked' }] });

    command('collect');

    const source = readFileSync(join(work, 'evidence.json'), 'utf8');
    expect(Math.max(...source.split('\n').map(line => Buffer.byteLength(line)))).toBeLessThan(50 * 1024);
    expect(read('evidence.json').issue.labels).toEqual([expect.stringMatching(/^label .*\[truncated\]$/s), 'blocked']);
  });

  it('uses the failed step in the recorded child, not an aborted sibling or an unrelated handler', () => {
    handoff('reserve:0\nimplement:69 land:1\n');
    snapshot(runDir(), 'incident', [
      { step: { name: 'land' }, status: 3, error: 'upstream failed' },
      { step: { name: 'implement' }, status: 2, children: [{ dagRunId: 'child' }] },
    ]);
    const stderr = join(root, 'child.err');
    file(stderr, 'GitHub DNS lookup failed\n');
    snapshot(join(runDir(), 'sub', 'child'), 'child', [{ step: { name: 'fetch_base' }, status: 2, stderr }]);
    snapshot(join(runDir(), 'sub', 'handler'), 'handler', [{ step: { name: 'alert' }, status: 2 }]);
    command('collect');
    expect(read('evidence.json')).toMatchObject({ stage: 'fetch_base', excerpts: ['GitHub DNS lookup failed'], missingIncident: [] });
  });

  it('uses the causal child run log when the failed step log is gone', () => {
    handoff('implement:69');
    snapshot(runDir(), 'incident', [{ step: { name: 'implement' }, status: 2, children: [{ dagRunId: 'child' }] }]);
    const log = join(root, 'child.log');
    file(log, 'GitHub DNS lookup failed\n');
    snapshot(join(runDir(), 'sub', 'child'), 'child', [{ step: { name: 'fetch_base' }, status: 2, stderr: join(root, 'pruned.err') }], undefined, log);
    command('collect');
    expect(read('evidence.json')).toMatchObject({ stage: 'fetch_base', excerpts: ['GitHub DNS lookup failed'],
      incidentGaps: ['missing step stderr'], missingIncident: [] });
  });

  it('defers a requeue when GitHub is unreachable, without an operator notification', () => {
    failureWithLogs();
    vi.mocked(issueView).mockImplementation(() => { throw Error('GitHub unavailable'); });
    command('collect');
    expect(read('evidence.json').incidentGaps).toContain('affected issue metadata unavailable from GitHub');
    verdict();
    command('plan');
    expect(read('plan.json').route).toBe('requeue');
    command('requeue');
    expect(notifyRun).not.toHaveBeenCalled();
    expect(gh).not.toHaveBeenCalled();
  });

  it('keeps pruned incidents analyzable and records fallback without notices or health issues', () => {
    for (const runId of ['pruned', 'another-pruned']) {
      vi.stubEnv('RUN_ID', runId);
      file(join(state, 'runs', runId, `rca-${kind}.json`), JSON.stringify({ ...incident, runId, stage: 'implement' }));
      command('collect');
      expect(console.log).toHaveBeenLastCalledWith(expect.stringContaining('"analyze":"yes"'));
      expect(read('evidence.json').missingIncident).toContain('incident run not retained or unreadable');
      command('fallback');
      const path = join(dags, '.dag-rca/history', `${runId}.json`);
      expect(JSON.parse(readFileSync(path, 'utf8')).incidents[`example:${runId}:${kind}`]).toMatchObject({
        diagnosis: 'missing or invalid checked attempt', stage: 'implement',
      });
    }
    expect(notifyRun).not.toHaveBeenCalled();
    expect(gh).not.toHaveBeenCalled();
  });
});

const rootUrl = 'https://github.com/owner/platform/issues/99';
const ticket = { classification: 'systemic-pipeline', owner_repo: 'owner/platform', cause_key: 'ci.missing-registration',
  recurrence: true, ticket_title: 'Restore check registration',
  ticket_body: '## Goal\n\nRestore CI registration.\n\n## Acceptance criteria\n\n- [ ] Enqueue CI. Expected: The check registers.' };
const connection = <T>(nodes: T[]) => ({ nodes, totalCount: nodes.length, pageInfo: { hasNextPage: false, endCursor: nodes.length ? 'cursor' : null } });
const priority = { __typename: 'IssueFieldSingleSelectValue', name: 'Urgent', field: { name: 'Priority' } };

function github() {
  type Event = { id: number; event: string; label: { name: string }; actor: { login: string }; created_at: string };
  const issues = new Map<string, { number: number; url: string; state: string; title: string; body: string;
    labels: { name: string }[]; blockers: string[]; events: Event[] }>();
  const add = (url: string, body = '') => {
    const issue = { number: Number(url.split('/').at(-1)), url, state: 'OPEN', title: 'Delivery', body,
      labels: [] as { name: string }[], blockers: [] as string[], events: [] as Event[] };
    issues.set(url, issue);
    return issue;
  };
  const first = add(issueUrl);
  const second = add('https://github.com/owner/sibling/issues/42');
  const third = add('https://github.com/owner/sibling/issues/43');
  third.labels.push({ name: 'blocked' });
  const label = (issue: typeof first, event: string, login = 'automation') => {
    issue.labels = event === 'labeled' ? [{ name: 'blocked' }] : [];
    issue.events.push({ id: issue.events.length + 1, event, label: { name: 'blocked' }, actor: { login }, created_at: '2026-12-12T14:01:00Z' });
  };
  let lostCreate = false, lostRelease = false;
  create.mockImplementation((_, args, _code, options) => {
    expect(args).toContain('Urgent');
    add(rootUrl, String(options.input));
    if (lostCreate) throw Error('lost creation response');
    return rootUrl;
  });
  vi.mocked(issueView).mockImplementation(c => issues.get(`https://github.com/${c.config.repo}/issues/${c.issue}`));
  vi.mocked(gh).mockImplementation((_, args) => {
    const tail = args.at(-1)!;
    if (args[0] === 'issue' && args[1] === 'view') return JSON.stringify({ state: issues.get(args[2])?.state });
    if (args[0] === 'issue' && args[1] === 'reopen') {
      issues.get(args[2])!.state = 'OPEN';
      return '';
    }
    if (args[0] === 'repo') return JSON.stringify({ nameWithOwner: 'owner/platform', isArchived: false, isDisabled: false });
    if (args[1] === 'user') return '{"login":"automation"}';
    if (tail.includes('state=all')) return JSON.stringify([[...issues.values()].filter(i => i.url === rootUrl).map(i => ({ body: i.body, html_url: i.url, labels: i.labels, state: i.state.toLowerCase() }))]);
    if (tail.endsWith('/events?per_page=100')) return JSON.stringify([issues.get(`https://github.com/${tail.replace(/^repos\//, '').split('/events')[0]}`)?.events]);
    if (args[1] === 'graphql') {
      const arg = (key: string) => args.find(value => value.startsWith(`${key}=`))?.split('=')[1];
      const node = issues.get(`https://github.com/${arg('owner')}/${arg('repo')}/issues/${arg('number')}`)!;
      return JSON.stringify({ data: { repository: { issue: { ...node,
        blockedBy: connection(node.blockers.map(url => ({ url }))), issueFieldValues: connection(node.url === rootUrl ? [priority] : []) } } } });
    }
    const issue = issues.get(args[2])!;
    if (tail === '--add-label=blocked') label(issue, 'labeled');
    else if (tail === '--remove-label=blocked') {
      label(issue, 'unlabeled');
      if (lostRelease) throw Error('lost release response');
    } else if (tail.startsWith('--add-blocked-by=')) issue.blockers.push(tail.split('=')[1]);
    else throw Error(`Unexpected GitHub call: ${args.join(' ')}`);
    return '';
  });
  const selectable = (issue: typeof first) => chooseIssue([{ data: { repository: {
    nameWithOwner: issue.url.split('/').slice(3, 5).join('/'), issues: connection([{ ...issue, id: issue.url,
      labels: connection(issue.labels), issueFieldValues: connection([]),
      issueDependenciesSummary: { blockedBy: issue.blockers.filter(url => issues.get(url)?.state === 'OPEN').length },
    }]),
  } } }], issue.url.split('/').slice(3, 5).join('/'), 'delivery', String(issue.number));
  return { first, second, third, issues, label, selectable, loseCreate: () => { lostCreate = true; }, loseRelease: () => { lostRelease = true; } };
}

function detected(lane = 'example', issue = '42', run = 'incident', overrides: Record<string, unknown> = {}, releasable = false) {
  for (const [key, value] of Object.entries({ LANE: lane, DAG: lane, RUN_ID: run, ISSUE: issue, KIND: kind })) vi.stubEnv(key, value);
  const identity = [lane, lane, run, issue, kind].join(':');
  file(join(work, 'evidence.json'), JSON.stringify({ identity, missingIncident: [], stage: 'implement', detail: 'Gateway rejected the connection', releasable,
    current: { startedAt: '2026-12-12T14:00:00Z' }, ...overrides }));
}

function sweep() {
  for (const key of ['LANE', 'DAG', 'RUN_ID', 'ISSUE', 'KIND']) vi.stubEnv(key, '');
  command('reconcile');
}

function fileCause(lane?: string, issue?: string) {
  detected(lane, issue);
  verdict(ticket);
  command('plan');
  expect(read('plan.json').route).toBe('file_issue');
  command('file-issue');
}

describe('autonomous RCA actions', () => {
  it('requeues a shared outage, preserves the normal queue policy, and escalates at the cap', () => {
    const hub = github();
    for (const run of ['first', 'second', 'capped']) {
      hub.label(hub.first, 'labeled');
      detected('example', '42', run, { recurrence: true, siblings: { sibling: [{ excerpts: ['Gateway rejected the connection'] }] } }, true);
      verdict({ recurrence: true });
      command('plan');
      if (run === 'capped') {
        expect(read('plan.json').reason).toBe('Cause or issue reached the failure limit');
        command('escalate-t3');
      } else {
        expect(read('plan.json').route).toBe('requeue');
        command('requeue');
        expect(hub.selectable(hub.first)).toBe(42);
        expect(notifyRun).not.toHaveBeenCalled();
      }
    }
    expect(notifyRun).toHaveBeenCalledOnce();
    const packet = vi.mocked(notifyRun).mock.calls[0][2];
    expect(packet).toMatch(/Attempt 1: example run first, issue 42, stage implement/);
    expect(packet).toMatch(/Attempt 2: example run second, issue 42, stage implement/);
    expect(packet).toMatch(/Attempt 3: example run capped, issue 42, stage implement/);
    expect(packet).toContain('Action: requeue');
    command('fallback');
    expect(notifyRun).toHaveBeenCalledOnce();
  });

  it('holds, drains and links multiple lanes to one Urgent issue; closure releases only owned holds', () => {
    const hub = github();
    vi.stubEnv('RCA_TEST_ACTIVE', '[{"dagRunId":"older","status":"queued"}]');
    fileCause();
    expect(hub.first.labels).toEqual([{ name: 'blocked' }]);
    expect(hub.first.blockers).toEqual([]);
    expect(create).not.toHaveBeenCalled();
    vi.stubEnv('RCA_TEST_ACTIVE', '[]');
    vi.mocked(console.log).mockClear();
    const diagnostics = vi.spyOn(console, 'error').mockImplementation(() => {});
    sweep();
    expect(diagnostics).toHaveBeenCalledWith(`RCA linked ${issueUrl} as blocked by ${rootUrl}`);
    fileCause('sibling');
    // This incident is the same sibling run, so it must not count again.
    fileCause('sibling', '43');
    expect(create).toHaveBeenCalledOnce();
    for (const issue of [hub.first, hub.second, hub.third]) {
      expect(issue.blockers).toEqual([rootUrl]);
      expect(hub.selectable(issue)).toBeUndefined();
    }
    hub.issues.get(rootUrl)!.state = 'CLOSED';
    hub.loseRelease();
    sweep();
    sweep();
    expect(hub.selectable(hub.first)).toBe(42);
    expect(hub.selectable(hub.second)).toBe(42);
    expect(hub.third.labels).toEqual([{ name: 'blocked' }]);
    expect(hub.selectable(hub.third)).toBeUndefined();
    expect(vi.mocked(gh).mock.calls.filter(([, args]) => args.includes('--remove-label=blocked'))).toHaveLength(2);
    expect(notifyRun).not.toHaveBeenCalled();
  });

  it('does not remove an operator replacement for a previously RCA-owned label', () => {
    const hub = github();
    fileCause();
    hub.label(hub.first, 'unlabeled', 'operator');
    hub.label(hub.first, 'labeled', 'operator');
    hub.issues.get(rootUrl)!.state = 'CLOSED';
    sweep();
    expect(hub.first.labels).toEqual([{ name: 'blocked' }]);
    expect(hub.selectable(hub.first)).toBeUndefined();
  });

  it('counts a recurrence after a blocker closes toward the third failure', () => {
    const hub = github();
    fileCause();
    const event = { repo: 'owner/example', causeRepo: ticket.owner_repo, cause: ticket.cause_key, issue: 42 };
    admit(gateDir(dags), { ...event, runId: 'second' }, { recordOnly: true });

    hub.issues.get(rootUrl)!.state = 'CLOSED';
    sweep();
    expect(hub.selectable(hub.first)).toBe(42);
    expect(causeRecords()[0]).toMatchObject({ status: 'open', verifiedAt: null, attempts: [{ verified: false }] });
    expect(previewNotice(gateDir(dags), { ...event, runId: 'recurrence' })).toMatchObject({ action: 'notify', failures: 3 });
    expect(notifyRun).not.toHaveBeenCalled();

    detected('example', '42', 'recurrence');
    verdict(ticket);
    command('plan');
    expect(read('plan.json').route).toBe('escalate_t3');
    command('escalate-t3');
    expect(notifyRun).toHaveBeenCalledOnce();
  });

  it('reads back a lost issue creation and reopens a closed root cause on recurrence', () => {
    const hub = github();
    hub.loseCreate();
    fileCause();
    sweep();
    const blocker = hub.issues.get(rootUrl)!;
    expect(hub.first.blockers).toEqual([rootUrl]);
    blocker.state = 'CLOSED';
    detected('example', '42', 'recurrence');
    verdict(ticket);
    command('plan');
    command('file-issue');
    expect(blocker.state).toBe('OPEN');
    expect(hub.first.labels).toEqual([{ name: 'blocked' }]);
    expect(gh).toHaveBeenCalledWith(expect.anything(), ['issue', 'reopen', rootUrl]);
    expect(commentOnce).toHaveBeenCalledWith(expect.anything(), 'rca-recurrence', expect.stringContaining('example run recurrence'));
    expect(causeRecords()[0]).toMatchObject({ status: 'reopened', issueUrl: rootUrl, attempts: [
      { runId: 'incident' }, { runId: 'recurrence', recurrence: true },
    ] });
    expect(create).toHaveBeenCalledOnce();
    expect(notifyRun).not.toHaveBeenCalled();
  });

  it('retains the hold and defers when the RCA analyzer is down', () => {
    const hub = github();
    hub.label(hub.first, 'labeled');
    detected('example', '42', 'incident', { excerpts: ['GitHub DNS lookup failed'] }, true);
    command('fallback');
    expect(hub.selectable(hub.first)).toBeUndefined();
    expect(readdirSync(join(dags, '.dag-rca/gate/deferred'))).toHaveLength(1);
    expect(notifyRun).not.toHaveBeenCalled();
  });

  it('hands off a well-shaped criteria conflict to hygiene and releases its hold after the in-place edit', () => {
    const hub = github();
    hub.label(hub.first, 'labeled');
    hub.first.body = '## Goal\n\nRestore CI registration.\n\n## Acceptance criteria\n\n- [ ] Commit a shell test. Expected: The check registers.';
    file(join(root, 'example', 'docs/constraints.md'), 'Use only Vitest for committed tests.\n');
    detected('example', '42', 'incident', { taskBlocked: true }, true);
    verdict({ classification: 'rule-conflict', task_reason: 'criteria-conflict' });
    command('plan');
    enqueue.mockReturnValue('');
    command('issue-hygiene');
    const path = join(state, 'rca/hygiene/42.json');
    const request = JSON.parse(readFileSync(path, 'utf8'));
    expect(enqueue).toHaveBeenCalledWith(expect.anything(), expect.arrayContaining([
      expect.stringContaining('issue-hygiene.yaml'), `LANE=example ISSUE=42 RCA_REQUEST=${request.id}`,
    ]), expect.anything(), expect.anything());
    expect(hub.first.labels).toEqual([{ name: 'blocked' }]);
    vi.stubEnv('HYGIENE_RCA_REQUEST', request.id);
    vi.stubEnv('HYGIENE_ISSUE', '42');
    vi.stubEnv('HYGIENE_LANE', 'example');
    hygieneGh.mockImplementation((_, args, _code, options) => {
      if (args[0] === 'api') return JSON.stringify([[{ number: 42, state: 'open', title: hub.first.title,
        body: hub.first.body, updated_at: '2026-12-12T14:01:00Z', user: { login: 'operator', type: 'User' } }]]);
      expect(args.slice(0, 2)).toEqual(['issue', 'edit']);
      hub.first.body = String(options.input);
      return '';
    });
    issueHygiene(['collect', '--work', work]);
    expect(read('snapshot.json')).toMatchObject({ rcaRequest: { id: request.id }, issues: [{ number: 42, errors: [] }] });
    const adapted = hub.first.body.replace('Commit a shell test', 'Run a disposable shell check outside the repository');
    file(join(work, 'plan.json'), JSON.stringify([{ number: 42, action: 'edit', body: adapted }]));
    issueHygiene(['apply', '--work', work]);
    expect(hub.first.body).toBe(adapted);
    sweep();
    expect(hub.selectable(hub.first)).toBe(42);
    expect(notifyRun).not.toHaveBeenCalled();
  });

  it.each([
    ['criteria-conflict', 'issue_hygiene'], ['credential-enrollment', 'requeue'],
    ['new-permission', 'requeue'], ['spending', 'requeue'],
    ['physical-action', 'requeue'], ['unconfirmed-hardware-cleanup', 'requeue'],
    ['design', 'requeue'], ['rule-change', 'requeue'],
  ])('analyzes a task block and routes %s to %s', (task_reason, route) => {
    failureWithLogs();
    file(join(state, 'runs/incident/harness-block.json'), JSON.stringify({ kind: 'task' }));
    command('collect');
    expect(read('evidence.json').taskBlocked).toBe(true);
    verdict({ classification: 'rule-conflict', task_reason });
    command('plan');
    expect(read('plan.json').route).toBe(route);

  });
});

function causeRecords() {
  const queue = join(dags, '.dag-rca');
  return readdirSync(queue).filter(name => /^cause-.*\.json$/.test(name))
    .map(name => JSON.parse(readFileSync(join(queue, name), 'utf8')));
}

describe('durable cause recovery', () => {
  it('uses the same T3 tracking files when a third-attempt notice loses its response', () => {
    const sent = new Map<string, string>();
    vi.mocked(notifyRun).mockImplementation((_, _kind, message, _rca, options) => {
      expect(options).toMatchObject({
        required: true, stateFile: expect.stringMatching(/t3-thread-cause-[a-f0-9]{64}$/),
        untrackedStartFile: expect.stringMatching(/t3-untracked-cause-[a-f0-9]{64}$/),
      });
      const path = (options as { stateFile: string }).stateFile;
      if (!sent.has(path)) {
        sent.set(path, message);
        throw Error('lost notification response');
      }
      return true;
    });
    for (const run of ['first', 'second', 'third']) {
      detected('example', '42', run);
      verdict();
      if (run === 'third') expect(() => command('fallback')).toThrow(/lost notification response/);
      else {
        command('fallback');
        expect(notifyRun).not.toHaveBeenCalled();
      }
    }
    expect(causeRecords()[0]).toMatchObject({ notified: false, status: 'open' });
    command('fallback');
    sweep();
    expect(sent.size).toBe(1);
    expect([...sent.values()][0]).toMatch(/Attempt 1:[\s\S]*run first[\s\S]*Attempt 2:[\s\S]*run second[\s\S]*Attempt 3:[\s\S]*run third/);
    expect(causeRecords()[0]).toMatchObject({ notified: true, status: 'escalated', attempts: [{}, {}, {}] });
  });

  it('counts distinct run incidents across affected issues and registered lanes', () => {
    github();
    for (const [lane, issue, run] of [['example', '42', 'first'], ['sibling', '42', 'second'], ['sibling', '43', 'third']]) {
      detected(lane, issue, run);
      verdict({ owner_repo: 'OWNER/platform', cause_key: 'agent.provider' });
      command('plan');
      command(run === 'third' ? 'escalate-t3' : 'requeue');
    }
    expect(causeRecords()).toHaveLength(1);
    expect(causeRecords()[0].attempts).toHaveLength(3);
    expect(notifyRun).toHaveBeenCalledOnce();
  });

  it('opens an RCA thread only on the third credential-enrollment failure', () => {
    github();
    for (const [index, run] of ['first', 'second', 'third'].entries()) {
      detected('example', '42', run, { excerpts: ['The existing credential is not enrolled; HTTP 403'] });
      verdict({ classification: 'rule-conflict', task_reason: 'credential-enrollment' });
      command('plan');
      const third = index === 2;
      expect(read('plan.json').route).toBe(third ? 'escalate_t3' : 'requeue');
      command(third ? 'escalate-t3' : 'requeue');
      expect(notifyRun).toHaveBeenCalledTimes(third ? 1 : 0);
    }
  });

  it.each([['change', undefined], ['replay', ' ']])('defers an attempt with missing or empty %s', (field, value) => {
    const hub = github();
    hub.label(hub.first, 'labeled');
    detected('example', '42', 'incident', {}, true);
    verdict({ [field]: value });
    expect(() => command('plan')).toThrow('Missing or invalid checked RCA attempt');
    command('fallback');
    expect(causeRecords()).toEqual([]);
    expect(hub.selectable(hub.first)).toBeUndefined();
    expect(notifyRun).not.toHaveBeenCalled();
    const dir = join(gateDir(dags), 'deferred');
    const [entry] = readdirSync(dir);
    expect(JSON.parse(readFileSync(join(dir, entry), 'utf8'))).toMatchObject({
      event: { runId: 'incident' }, reason: 'missing or invalid checked attempt',
    });
  });

  it.each(['issue-local', 'ambiguous'])('requeues a low-confidence %s verdict without a thread', classification => {
    detected();
    verdict({ classification, confidence: 0.1 });
    command('plan');
    expect(read('plan.json').route).toBe('requeue');
    command('requeue');
    expect(causeRecords()[0]).toMatchObject({ cause: 'fallback-42-implement', attempts: [{ action: 'requeue' }] });
    expect(notifyRun).not.toHaveBeenCalled();
  });
});

function experimentLane(issue: string, run: string, kind: string) {
  const laneRoot = join(root, 'example', '.dagu');
  const dag = 'example-experiment';
  const experimentState = join(laneRoot, 'retained');
  const laneFile = join(laneRoot, 'lane.env');
  file(laneFile, readFileSync(laneFile, 'utf8') + `EXPERIMENT_STATE_DIR=${experimentState}\n`);
  file(join(laneRoot, `${dag}.yaml`), 'steps: []\n');
  symlinkSync(join(laneRoot, `${dag}.yaml`), join(dags, `${dag}.yaml`));
  vi.stubEnv('DAG', dag);
  vi.stubEnv('ISSUE', issue);
  vi.stubEnv('RUN_ID', run);
  vi.stubEnv('KIND', kind);
  return { laneFile, experimentState, runDir: join(experimentState, 'runs', run), dag };
}

describe('retained experiment RCA', () => {
  it.each([['737', 'experiment_escalation', 'FAIL'], ['738', 'experiment_inconclusive', 'PASS']])(
    're-reviews DHCP fixture issue %s from %s using retained evidence and publishes %s',
    (issue, kind, outcome) => {
      const run = 'dhcp-rejected';
      const { laneFile, experimentState, runDir, dag } = experimentLane(issue, run, kind);
      const retained = 'VERDICT: INCONCLUSIVE\nSummary: DHCP evidence needs a fresh review.\n\nThe retained capture contains the response.\n';
      const draft = retained.replace('INCONCLUSIVE', outcome);
      file(join(runDir, 'report.md'), retained);
      file(join(runDir, 'experiment.json'), '{"phase":"rejected"}');
      file(join(runDir, 'offline.log'), 'The DHCP criterion can be evaluated from the retained capture.');
      file(join(runDir, 'review/offline.txt'), 'passed');
      file(join(runDir, 'review/report.md'), retained);
      file(join(runDir, 'review/flags.txt'), 'none');
      file(join(experimentState, 'pi', run, 'reviewer', 'session.jsonl'), '{}');
      enqueue.mockReturnValue('');
      rca(['enqueue', '--lane', laneFile, '--run-id', run, '--dag', dag, '--issue', issue, '--kind', kind,
        '--stage', 'review_report', '--detail', 'DHCP review rejected', '--releasable']);
      expect(enqueue).toHaveBeenCalledWith(expect.anything(), ['--context', 'local', 'enqueue', 'dag-rca', '--params',
        `LANE=example DAG=${dag} RUN_ID=${run} ISSUE=${issue} KIND=${kind}`], expect.anything(), expect.anything());
      const url = `https://github.com/owner/example/issues/${issue}`;
      const affected = { number: Number(issue), url, state: 'OPEN', title: 'Test DHCP', body: '', labels: [{ name: 'blocked' }] };
      vi.mocked(issueView).mockReturnValue(affected);
      vi.mocked(issueClose).mockImplementation(() => { affected.state = 'CLOSED'; });
      vi.mocked(gh).mockImplementation((_, args) => {
        if (args[1] === 'user') return '{"login":"automation"}';
        if (args.at(-1)?.endsWith('/events?per_page=100')) {
          return JSON.stringify([[{ id: 1, event: 'labeled', actor: { login: 'automation' }, label: { name: 'blocked' },
            created_at: '2026-12-12T14:01:00Z' }]]);
        }
        expect(args).toEqual(['issue', 'edit', url, '--remove-label=blocked']);
        affected.labels = [];
        return '';
      });
      command('collect');
      expect(read('evidence.json')).toMatchObject({ stage: 'review_report', logFiles: expect.arrayContaining(
        ['experiment.json', 'report.md', 'offline.log', 'review/flags.txt', 'review/offline.txt', 'review/report.md']
          .map(path => expect.objectContaining({ path: join(runDir, path) })),
      ) });
      expect(read('evidence.json').logFiles).toContainEqual(expect.objectContaining({ path: join(experimentState, 'pi', run, 'reviewer') }));
      file(join(work, 'retained-report.md'), draft);
      verdict({ classification: 'review-only' });
      command('plan');
      expect(read('plan.json').route).toBe('rereview_retained');
      file(join(work, 'retained-review.txt'), `REPORT SHA256: ${read('retained-input.json').digest}\nAPPROVE ${outcome}\n`);
      command('rereview-retained');
      expect(commentOnce).toHaveBeenCalledWith(expect.anything(), 'experiment', expect.stringContaining(draft));
      expect(issueClose).toHaveBeenCalledOnce();
      expect(affected.labels).toEqual([]);
      expect(causeRecords()[0].attempts[0]).toMatchObject({ action: 'rereview_retained', verified: true });
      expect(notifyRun).toHaveBeenCalledTimes(outcome === 'PASS' ? 1 : 0);
      if (outcome === 'PASS') {
        expect(vi.mocked(notifyRun).mock.calls[0].slice(1)).toEqual(['experiment PASS', expect.stringContaining(url)]);
      }
    },
  );
});

describe('isolated fix replay', () => {
  const terminalFailures: Partial<Record<string, string>> = {
    red: 'PR check CI ended with FAILURE',
    stale: 'PR check CI ended with STALE',
    closed: 'PR was closed without merging',
    conflict: 'PR has a merge conflict',
    behind: 'fix PR is behind base branch',
    'changed-head': 'fix PR head changed after approval',
    'merged-replay': 'Verification replay must pass on the merged commit',
  };
  it.each(['none', 'registration', 'view', 'watch', 'merge', 'pending', 'merged-red', ...Object.keys(terminalFailures)])(
    'reconciles the approved fix after late check registration (scenario: %s)', interruption => {
    vi.stubEnv('RCA_CI_REGISTER_POLLS', '2');
    vi.stubEnv('RCA_CI_REGISTER_INTERVAL_MS', '0');
    const hub = github();
    const primary = join(root, 'example');
    const remote = join(root, 'origin.git');
    const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    git(root, 'init', '--bare', '-b', 'main', remote);
    git(primary, 'init', '-b', 'main');
    git(primary, 'config', 'user.email', 'automation@example.org');
    git(primary, 'config', 'user.name', 'Fixture');
    git(primary, 'remote', 'add', 'origin', remote);
    file(join(primary, 'check.txt'), 'original\n');
    file(join(primary, '.dagu/gate.sh'), 'test "$(cat check.txt)" = fixed\n');
    git(primary, 'add', '.');
    git(primary, 'commit', '-m', 'Initial fixture');
    git(primary, 'push', 'origin', 'main');
    const failure = terminalFailures[interruption];
    if (failure) {
      for (const run of ['first', 'second']) {
        detected('example', '42', run);
        verdict({ owner_repo: 'owner/example', cause_key: 'fixture.marker' });
        command('plan');
        command('requeue');
      }
      detected();
    }
    failureWithLogs();
    hub.label(hub.first, 'labeled');
    command('collect');
    file(join(work, 'evidence.json'), JSON.stringify({ ...read('evidence.json'), releasable: true }));
    command('checkout');
    const path = join(work, 'checkout');
    git(path, 'config', 'user.email', 'automation@example.org');
    git(path, 'config', 'user.name', 'Fixture');
    git(path, 'switch', '-c', 'rca-fixture');
    file(join(path, 'check.txt'), 'fixed\n');
    git(path, 'add', 'check.txt');
    git(path, 'commit', '-m', 'Restore marker');
    const sha = git(path, 'rev-parse', 'HEAD');
    const mergedSha = interruption === 'merged-replay'
      ? git(path, 'commit-tree', git(path, 'rev-parse', 'HEAD~1^{tree}'), '-p', sha, '-m', 'Merged with a regression')
      : sha;
    const pr = 'https://github.com/owner/example/pull/23';
    const queue = join(dags, '.dag-rca');
    const job = () => readdirSync(queue).filter(name => name.startsWith('job-') && name.endsWith('.json'))
      .map(name => JSON.parse(readFileSync(join(queue, name), 'utf8'))).find(job => job.runId === incident.runId);
    let prState = 'OPEN';
    let views = 0;
    let interrupted = false;
    let recovering = false;
    let checks: object[] | undefined;
    const issueGh = vi.mocked(gh).getMockImplementation()!;
    vi.mocked(gh).mockImplementation((c, args, options) => {
      if (args[0] !== 'pr') return issueGh(c, args, options);
      if (args[1] === 'list') return '[]';
      if (args[1] === 'create') return pr;
      if (args[1] === 'view') {
        expect(args[2]).toBe(pr);
        expect(job().fixPr).toBe(pr);
        views++;
        if (interruption === 'view' && views === 1) throw Error('PR view temporarily unavailable');
        const delayed = (failure && interruption !== 'merged-replay') || ['registration', 'pending', 'merged-red'].includes(interruption);
        const registered = recovering || (!delayed && views >= 2);
        const headRefOid = recovering && interruption === 'changed-head' ? 'a'.repeat(40) : sha;
        const mergeStates: Partial<Record<string, string>> = { conflict: 'DIRTY', behind: 'BEHIND' };
        const mergeStateStatus = (recovering && mergeStates[interruption]) || 'UNKNOWN';
        return JSON.stringify({ url: pr, state: prState, headRefOid, baseRefName: 'main', mergeCommit: { oid: mergedSha }, mergeStateStatus,
          statusCheckRollup: checks ?? (registered ? [{ name: 'CI', conclusion: 'SUCCESS' }] : []) });
      }
      if (args[1] === 'checks') {
        expect(args).toEqual(['pr', 'checks', pr, '--watch']);
        expect(views).toBeGreaterThanOrEqual(2);
        if (interruption === 'watch' && !interrupted) {
          interrupted = true;
          throw Error('CI checks still pending');
        }
        return '';
      }
      expect(args).toEqual(['pr', 'merge', pr, '--match-head-commit', sha, '--squash', '--delete-branch']);
      if (interruption === 'merge' && !interrupted) {
        interrupted = true;
        throw Error('Merge temporarily unavailable');
      }
      git(path, 'push', 'origin', `${mergedSha}:main`);
      prState = 'MERGED';
      return '';
    });
    verdict({ classification: 'systemic-pipeline', owner_repo: 'owner/example', cause_key: 'fixture.marker',
      fix_branch: 'rca-fixture', verify_cmd: 'test "$(cat check.txt)" = fixed && printf replayed > "$RCA_WORK/replay-proof"' });
    command('plan');
    expect(readFileSync(join(work, 'qa-input.txt'), 'utf8')).toContain('+fixed');
    file(join(work, 'qa.txt'), `APPROVE ${sha}\n`);
    if (interruption === 'none' || interruption === 'merged-replay') {
      command('fix-pr');
      expect(causeRecords()[0]).toMatchObject({ status: 'open', fixPr: pr, fixCommit: mergedSha });
      command('verify');
    } else {
      expect(() => command('fix-pr')).toThrow();
      command('fallback');
      expect(job()).toMatchObject({ action: 'fix_pr', fixPr: pr, done: false });
      expect(causeRecords()[0]).toMatchObject({ status: 'open', fixPr: pr, fixCommit: null });
      expect(hub.first.labels).toEqual([{ name: 'blocked' }]);
      expect(notifyRun).not.toHaveBeenCalled();
      recovering = true;
      if (interruption === 'pending') {
        for (const rollup of [[], [{ name: 'CI', status: 'IN_PROGRESS', conclusion: '' }]]) {
          checks = rollup;
          const count = vi.mocked(gh).mock.calls.length;
          sweep();
          expect(vi.mocked(gh).mock.calls.slice(count).filter(([, args]) => args[0] === 'pr').map(([, args]) => args[1])).toEqual(['view']);
          expect(job()).toMatchObject({ fixPr: pr, done: false });
          expect(hub.first.labels).toEqual([{ name: 'blocked' }]);
          expect(notifyRun).not.toHaveBeenCalled();
        }
        checks = [{ conclusion: 'SUCCESS' }, { conclusion: 'NEUTRAL' }, { conclusion: 'SKIPPED' }];
      }
      if (interruption === 'red') checks = [{ name: 'CI', conclusion: 'FAILURE' }, { status: 'IN_PROGRESS' }];
      if (interruption === 'stale') checks = [{ context: 'CI', state: 'STALE' }];
      if (interruption === 'closed') prState = 'CLOSED';
      if (interruption === 'merged-red') {
        git(path, 'push', 'origin', `${mergedSha}:main`);
        prState = 'MERGED';
        checks = [{ name: 'Optional CI', conclusion: 'FAILURE' }];
      }
      sweep();
    }
    expect(job()).toMatchObject({ action: 'fix_pr', fixPr: pr, done: true });
    expect(hub.first.labels).toEqual([]);
    if (failure) {
      expect(causeRecords()[0]).toMatchObject({ status: 'escalated', attempts: [{}, {},
        { verified: false, fixFailure: failure, check: { replay: expect.stringContaining(failure) } }] });
      expect(hub.selectable(hub.first)).toBe(42);
      expect(notifyRun).toHaveBeenCalledOnce();
      expect(vi.mocked(notifyRun).mock.calls[0][2]).toContain('Attempt 3: example run incident, issue 42, stage implement');
      const prActions = vi.mocked(gh).mock.calls.filter(([, args]) => args[0] === 'pr' && ['checks', 'merge'].includes(args[1]));
      expect(prActions.map(([, args]) => args[1])).toEqual(interruption === 'merged-replay' ? ['checks', 'merge'] : []);
      const count = views;
      sweep();
      expect(views).toBe(count);
      expect(notifyRun).toHaveBeenCalledOnce();
      return;
    }
    if (interruption === 'pending') {
      const calls = vi.mocked(gh).mock.calls.filter(([, args]) => args[0] === 'pr').map(([, args]) => args).slice(-3);
      expect(calls.map(args => args[1])).toEqual(['view', 'merge', 'view']);
    }
    if (interruption === 'merged-red') {
      expect(vi.mocked(gh).mock.calls.filter(([, args]) => args[0] === 'pr' && ['checks', 'merge'].includes(args[1]))).toEqual([]);
    }
    expect(vi.mocked(gh).mock.calls.filter(([, args]) => args[0] === 'pr' && args[1] === 'create')).toHaveLength(1);
    expect(causeRecords()[0].attempts[0].check.replay).toContain(`merged commit ${sha} passed`);
    expect(readFileSync(join(work, 'replay-proof'), 'utf8')).toBe('replayed');
    expect(readFileSync(join(primary, 'check.txt'), 'utf8')).toBe('original\n');
    expect(git(primary, 'branch', '--show-current')).toBe('main');
    expect(causeRecords()[0]).toMatchObject({ status: 'fixed', verifiedAt: expect.any(String), attempts: [{ verified: true }] });

    detected('example', '42', 'returned');
    verdict({ classification: 'ambiguous', owner_repo: 'owner/example', cause_key: 'fixture.marker' });
    command('plan');
    command('requeue');
    expect(causeRecords()[0]).toMatchObject({ status: 'reopened', attempts: [{ verified: true }, { recurrence: true, verified: false }] });
    expect(notifyRun).not.toHaveBeenCalled();

    detected('example', '42', 'returned-again');
    verdict({ classification: 'ambiguous', owner_repo: 'owner/example', cause_key: 'fixture.marker' });
    command('plan');
    command('requeue');
    expect(notifyRun).not.toHaveBeenCalled();
    expect(causeRecords()[0]).toMatchObject({ status: 'reopened', attempts: [{}, {}, {}] });
  });
});
