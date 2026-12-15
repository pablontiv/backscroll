import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { gh, issueView, notifyRun } from './delivery.mjs';
import { rca } from './rca.mjs';
import { chooseIssue } from './select.mjs';
import { issueHygiene } from './issue-hygiene.mjs';

const { create, hygieneGh, enqueue } = vi.hoisted(() => ({ create: vi.fn(), hygieneGh: vi.fn(), enqueue: vi.fn() }));
vi.mock('./runtime.mjs', async importOriginal => {
  const runtime = await importOriginal<typeof import('./runtime.mjs')>();
  return { ...runtime, checked: (...args: Parameters<typeof runtime.checked>) =>
    String(args[1]?.[0]).endsWith('/issue-create.mjs') ? create(...args)
      : args[0] === 'gh' && hygieneGh.getMockImplementation() ? hygieneGh(...args)
        : args[1]?.includes('enqueue') && enqueue.getMockImplementation() ? enqueue(...args) : runtime.checked(...args) };
});

vi.mock('./delivery.mjs', () => ({ commentOnce: vi.fn(), gh: vi.fn(), issueView: vi.fn(), notifyRun: vi.fn() }));

const incident = { dag: 'example', runId: 'incident', issue: '42' };
const issueUrl = 'https://github.com/owner/example/issues/42';
const healthUrl = 'https://github.com/pablontiv/a4s/issues/999';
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

function verdict(overrides: Record<string, unknown> = {}) {
  file(join(work, 'verdict.json'), JSON.stringify({ classification: 'transient', summary: 'Connection failed',
    root_cause: 'Gateway rejected the connection', recurrence: false, owner_repo: null, cause_key: null,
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
      missingIncident: [], history: [{ runId: 'other', gaps: ['missing step stderr', 'missing usable failure logs'] }] });
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('"analyze":"yes"'));
    verdict();
    command('plan');
    expect(read('plan.json')).toMatchObject({ route: 'requeue', verdict: { classification: 'transient' } });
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

  it.each(['cap', 'task block'])('escalates a %s without opening a health issue', (outcome) => {
    handoff('implement');
    if (outcome === 'cap') {
      file(join(state, 'rca/attempts/example#42.json'), JSON.stringify({ attempts: 2, events: { first: {}, second: {} } }));
    } else {
      file(join(state, 'runs/incident/attempt-ledger.json'), JSON.stringify({ result: { outcome: 'blocked' } }));
    }
    command('collect');
    expect(read('evidence.json')).toMatchObject({ missingEvidenceFailure: false });
    if (outcome === 'task block') verdict({ classification: 'rule-conflict', task_reason: 'design' });
    command('plan');
    expect(read('plan.json')).toMatchObject({ route: 'escalate_t3', reason: expect.stringMatching(new RegExp(outcome, 'i')) });
    command('escalate-t3');
    expect(notifyRun).toHaveBeenCalledOnce();
    expect(gh).not.toHaveBeenCalled();
  });

  it('reports each pruned incident but creates only one open RCA-health issue across skips', () => {
    let openIssue: { html_url: string; body: string } | undefined;
    let created = 0;
    vi.mocked(gh).mockImplementation((_, args, options) => {
      if (args[0] === 'api') return JSON.stringify([openIssue ? [openIssue] : []]);
      expect(args.slice(0, 4)).toEqual(['issue', 'create', '--repo', 'pablontiv/a4s']);
      created++;
      openIssue = { html_url: healthUrl, body: String(options?.input) };
      return healthUrl;
    });
    for (const name of ['pruned-incident', 'another-pruned-incident']) {
      vi.stubEnv('RUN_ID', name);
      const dir = join(state, 'runs', name);
      file(join(dir, `rca-${kind}.json`), JSON.stringify({ ...incident, runId: name, stage: 'implement', detail: 'Original incident alert' }));
      command('collect');
      expect(console.log).toHaveBeenCalledWith(expect.stringContaining('"missing":"yes"'));
      expect(read('evidence.json').missingIncident).toContain('incident run not retained or unreadable');
      expect(() => command('plan')).toThrow(/Missing incident evidence/);
      command('fallback');
    }
    expect(notifyRun).toHaveBeenCalledTimes(2);
    expect(notifyRun).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), expect.stringContaining('Original incident alert'), true, { required: true });
    expect(created).toBe(1);
    expect(console.log).toHaveBeenCalledWith(`RCA health issue: ${healthUrl}`);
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
  file(join(work, 'evidence.json'), JSON.stringify({ identity, missingIncident: [], stage: 'implement', releasable,
    current: { startedAt: '2026-12-12T14:00:00Z' }, ...overrides }));
}

function sweep() {
  for (const key of ['LANE', 'DAG', 'RUN_ID', 'ISSUE', 'KIND']) vi.stubEnv(key, '');
  command('collect');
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
        expect(read('plan.json').reason).toMatch(/cap/);
        command('escalate-t3');
      } else {
        expect(read('plan.json').route).toBe('requeue');
        command('requeue');
        expect(hub.selectable(hub.first)).toBe(42);
        expect(notifyRun).not.toHaveBeenCalled();
      }
    }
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
    const stdout = vi.mocked(console.log).mock.calls.map(([line]) => line).join('\n');
    expect(JSON.parse(stdout)).toMatchObject({ analyze: 'no', missing: 'no' });
    expect(diagnostics).toHaveBeenCalledWith(`RCA linked ${issueUrl} as blocked by ${rootUrl}`);
    fileCause('sibling');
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

  it('reuses a marker after a lost create response, but rejects cycles and RCA-of-RCA', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const hub = github();
    hub.loseCreate();
    fileCause();
    const blocker = hub.issues.get(rootUrl)!;
    blocker.blockers.push(hub.second.url);
    fileCause('sibling');
    expect(hub.second.blockers).toEqual([]);
    blocker.blockers.length = 0;
    fileCause('sibling', '43');
    expect(hub.third.blockers).toEqual([rootUrl]);
    expect(create).toHaveBeenCalledOnce();
    detected('example', '42', 'root-failed', { issue: { state: 'OPEN', rootCause: true } });
    verdict(ticket);
    command('plan');
    expect(read('plan.json').reason).toMatch(/root-cause issue failed/);
    sweep();
    expect(hub.first.blockers).toEqual([rootUrl]);
    expect(notifyRun).toHaveBeenCalledOnce();
  });

  it('uses evidence of a network outage when the RCA analyzer is also down', () => {
    const hub = github();
    hub.label(hub.first, 'labeled');
    detected('example', '42', 'incident', { excerpts: ['GitHub DNS lookup failed'] }, true);
    command('fallback');
    expect(hub.selectable(hub.first)).toBe(42);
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
    ['criteria-conflict', 'issue_hygiene'], ['credential-enrollment', 'enroll_credential'],
    ['credential-change', 'escalate_t3'], ['physical-evidence', 'escalate_t3'], ['design', 'escalate_t3'], ['rule-change', 'escalate_t3'],
  ])('analyzes a task block and routes %s to %s', (task_reason, route) => {
    failureWithLogs();
    file(join(state, 'runs/incident/harness-block.json'), JSON.stringify({ kind: 'task' }));
    command('collect');
    expect(read('evidence.json').taskBlocked).toBe(true);
    verdict({ classification: 'rule-conflict', task_reason });
    command('plan');
    expect(read('plan.json').route).toBe(route);
    if (route === 'enroll_credential') {
      command('enroll-credential');
      expect(notifyRun).toHaveBeenCalledWith(expect.anything(), expect.stringContaining('agent'),
        expect.stringContaining('Do not request, print, copy into chat, or disclose the token'), false, { required: true });
    }
  });
});
