#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import contract from '../delivery-eligibility.v1.json' with { type: 'json' };
import { lifecycleCases, selectorCases } from './queue-fixtures.v1.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const a4s = resolve(here, '../../..');
const hash = input => createHash('sha256').update(input).digest('hex');
export const scriptRevision = path => hash(readFileSync(path));
export function selectorEvidence(repo) {
  return [{ id: 'policy-version', snapshot: { args: ['--policy-version'] },
    expected: { status: 0, stdout: String(contract.version) } }, ...selectorCases(repo)]
    .map(({ id, snapshot, expected }) => ({ id, inputSha256: hash(JSON.stringify(snapshot)), expected }));
}

export function matchesExpected(expected, actual) {
  return Object.entries(expected).every(([key, value]) => value === 'nonzero' && key === 'status'
    ? Number.isInteger(actual?.status) && actual.status !== 0 : JSON.stringify(actual?.[key]) === JSON.stringify(value));
}
export function report(repo, id, snapshot, revision, expected, actual) {
  const pass = matchesExpected(expected, actual);
  const { stderr, ...result } = actual;
  console.log(JSON.stringify({ policyVersion: contract.version, repo, id, inputSha256: hash(JSON.stringify(snapshot)),
    revision, expected, actual: pass ? result : actual, pass }));
  if (!pass) process.exitCode = 1;
  return pass;
}

export function run(executable, args, cwd, env) {
  const result = spawnSync(executable, args, { cwd, env, encoding: 'utf8' });
  return { status: result.status, stdout: (result.stdout ?? '').replace(/\n$/, ''), stderr: result.stderr ?? '',
    ...(result.error || result.signal ? { error: result.error?.message ?? result.signal } : {}) };
}

// This executable has no fallback to real gh. Check the request before
// returning any synthetic data, and reject every unmodeled operation.
const mockGh = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const input = JSON.parse(fs.readFileSync(process.env.SNAPSHOT));
const { pages } = input;
const field = name => args.find(arg => arg.startsWith(name + '='))?.slice(name.length + 1);
function check(ok) { if (!ok) throw new Error('Unexpected mock gh arguments: ' + args.join(' ')); }
if (args[0] === 'api' && args[1] === 'graphql') {
  const query = field('query');
  check(pages !== undefined && field('owner') + '/' + field('repo') === process.env.GH_REPO && /states:\\s*OPEN/.test(query));
  if (args.includes('--paginate')) {
    check(args.includes('--slurp') && query.includes('$endCursor'));
    console.log(typeof pages === 'string' ? pages : JSON.stringify(pages));
  } else {
    const cursor = field('endCursor') ?? field('cursor');
    const index = cursor === undefined ? 0 : pages.findIndex(p => p.data.repository.issues.pageInfo.endCursor === cursor) + 1;
    check(cursor === undefined || index > 0);
    const result = typeof pages === 'string' ? pages : JSON.stringify(pages[index] ?? null);
    console.log(result);
  }
  process.exitCode = input.ghStatus ?? 0;
} else {
  const state = JSON.parse(fs.readFileSync(process.env.ISSUE_STATE));
  if (args[0] === 'api' && args.includes('--paginate') && args.at(-1).includes('/issues/16/comments')) console.log('[]');
  else {
    check(args[0] === 'issue' && args[2] === '16' && args.includes(process.env.GH_REPO));
    if (args[1] === 'edit') {
      check(args.includes('--add-label') && args.at(-1) === 'blocked');
      state.labels = [...new Set([...state.labels, 'blocked'])];
    } else if (args[1] === 'comment') {
      if (input.failComment) process.exit(1);
    } else if (args[1] === 'view') {
      if (args.includes('--jq')) console.log(state.state);
      else console.log(JSON.stringify({ ...state, labels: state.labels.map(name => ({ name })),
        number: 16, title: 'fixture', body: '', comments: [], url: 'https://github.com/' + process.env.GH_REPO + '/issues/16' }));
    } else if (args[1] === 'close') state.state = 'CLOSED';
    else check(false);
    fs.writeFileSync(process.env.ISSUE_STATE, JSON.stringify(state));
  }
}
`;

function exercise(repo, root, lifecycle, revision, selectorOnly, pinned = false) {
  const selector = join(root, '.dagu/next-issue.sh');
  const tmp = mkdtempSync(join(tmpdir(), 'queue-conformance-'));
  try {
    const env = { PATH: `${tmp}:${process.env.PATH}`, HOME: tmp, GH_REPO: repo, GH_PROMPT_DISABLED: '1',
      SNAPSHOT: join(tmp, 'snapshot.json'), ISSUE_STATE: join(tmp, 'issue.json'), T3_BIN: join(tmp, 't3'),
      GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' };
    writeFileSync(join(tmp, 'gh'), mockGh, { mode: 0o755 });
    writeFileSync(env.T3_BIN, '#!/usr/bin/env bash\ncat >/dev/null\necho mock-thread\n', { mode: 0o755 });
    for (const blocked of ['dagu', 'curl', 'ssh', 'sbx', 'pi']) {
      writeFileSync(join(tmp, blocked), '#!/usr/bin/env bash\necho "Unexpected external command in fixture" >&2\nexit 99\n', { mode: 0o755 });
    }
    const selectorRevision = { commit: revision, selector: scriptRevision(selector), pinned };
    const version = run(selector, ['--policy-version'], root, env);
    if (!report(repo, 'policy-version', { args: ['--policy-version'] }, selectorRevision,
      { status: 0, stdout: String(contract.version) }, version)) return;
    for (const { id, snapshot, expected } of selectorCases(repo)) {
      writeFileSync(env.SNAPSHOT, JSON.stringify(snapshot));
      report(repo, id, snapshot, selectorRevision, expected, run(selector, snapshot.args, root, env));
    }
    if (selectorOnly) return;

    const script = join(root, lifecycle);
    const lifecycleRevision = { ...selectorRevision, lifecycle: scriptRevision(script) };
    for (const fixture of lifecycleCases) {
      const { id, expected, ...snapshot } = fixture;
      writeFileSync(env.SNAPSHOT, JSON.stringify(snapshot));
      writeFileSync(env.ISSUE_STATE, JSON.stringify({ state: snapshot.state, labels: snapshot.labels }));
      const runState = join(tmp, id);
      mkdirSync(runState);
      writeFileSync(join(runState, 'stage'), 'qa\n');
      writeFileSync(join(runState, 'count'), '3\n');
      writeFileSync(join(runState, 'diagnostics'), 'mock rejection\n');
      const actual = run(script, [snapshot.command], root, {
        ...env, RUN_ID: id, STATE_DIR: runState, RUN_STATE: runState, ARTIFACTS: runState, REPO_ROOT: root,
        ISSUE_NUM: '16', BASE: 'main', LANDED_COMMIT: 'a'.repeat(40),
      });
      const state = JSON.parse(readFileSync(env.ISSUE_STATE));
      report(repo, id, snapshot, lifecycleRevision, expected, { ...actual, ...state });
      if (id !== 'escalate-blocked' && id !== 'close-after-landing') continue;
      for (const requeue of id === 'escalate-blocked' ? [false, true] : [false]) {
        const { snapshot: selection } = selectorCases(repo).find(test => test.id === 'unlabeled-default');
        const issues = selection.pages[0].data.repository.issues;
        const issue = issues.nodes[0];
        Object.assign(issue, { number: 16, id: 'issue-16', url: `https://github.com/${repo}/issues/16` });
        if (state.state === 'CLOSED') Object.assign(issues, { nodes: [], totalCount: 0, pageInfo: { hasNextPage: false, endCursor: null } });
        if (state.labels.includes('blocked') && !requeue) {
          issue.labels = { nodes: [{ name: 'blocked' }], totalCount: 1, pageInfo: { hasNextPage: false, endCursor: 'label' } };
        }
        selection.args = ['16'];
        writeFileSync(env.SNAPSHOT, JSON.stringify(selection));
        report(repo, `${id}-${requeue ? 'operator-requeue' : 'not-selectable'}`, selection, lifecycleRevision,
          { status: 0, stdout: requeue ? '16' : '' }, run(selector, selection.args, root, env));
      }
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

const git = (root, args) => run('git', args, root, { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' });
function main(args) {
  if (contract.version !== 1) throw new Error('Unrecognized queue contract version');
  if (args.length === 1 && ['--a4s', '--a4s-selector'].includes(args[0])) {
    exercise('pablontiv/a4s', a4s, '.dagu/delivery.sh', git(a4s, ['rev-parse', 'HEAD']).stdout || null, args[0] === '--a4s-selector');
  } else if (args.length === 4 && args[0] === '--lane') {
    const [, repo, path, lifecycle] = args;
    if (!contract.repositories.includes(repo)) throw new Error(`Unregistered lane: ${repo}`);
    const root = resolve(path);
    exercise(repo, root, lifecycle, git(root, ['rev-parse', 'HEAD']).stdout || null, false);
  } else if (args.length === 2 && args[0] === '--all') {
    const manifestFile = resolve(args[1]);
    const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
    if (Object.keys(manifest).sort().join() !== [...contract.repositories].sort().join()) {
      throw new Error('Conformance manifest must name exactly all registered lanes');
    }
    const roots = new Set();
    const testedA4s = git(a4s, ['rev-parse', 'HEAD']);
    if (testedA4s.status !== 0 || testedA4s.stdout !== manifest['pablontiv/a4s'].sha) {
      throw new Error('Aggregate gate must pin the A4S revision running the gate');
    }
    const inputs = contract.repositories.map(repo => {
      const { path, sha, lifecycle } = manifest[repo];
      const root = realpathSync(resolve(dirname(manifestFile), path));
      if (roots.has(root) || !/^[a-f0-9]{40}$/.test(sha) || typeof lifecycle !== 'string' ||
          !/^\.dagu\/[\w./-]+$/.test(lifecycle) || lifecycle.split('/').includes('..')) throw new Error(`Invalid pin or adapter for ${repo}`);
      roots.add(root);
      const head = git(root, ['rev-parse', 'HEAD']);
      const top = git(root, ['rev-parse', '--show-toplevel']);
      const checkout = git(root, ['status', '--porcelain']);
      const tracked = git(root, ['ls-files', '--error-unmatch', '.dagu/next-issue.sh', lifecycle]);
      if (head.status !== 0 || head.stdout !== sha || top.status !== 0 || realpathSync(top.stdout) !== root ||
          checkout.status !== 0 || checkout.stdout || tracked.status !== 0 ||
          !['.dagu/next-issue.sh', lifecycle].every(file => {
            const entry = join(root, file);
            return realpathSync(entry).startsWith(`${root}/`) && statSync(entry).isFile();
          })) throw new Error(`Missing, dirty or unpinned checkout/entrypoints for ${repo}`);
      return [repo, root, lifecycle, sha];
    });
    for (const input of inputs) exercise(...input, false, true);
  } else {
    throw new Error('Usage: queue-conformance.mjs --a4s | --a4s-selector | --lane OWNER/REPO CHECKOUT LIFECYCLE | --all MANIFEST.json');
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(process.argv.slice(2)); }
  catch (error) { console.error(`queue-conformance: ${error.message}`); process.exitCode = 1; }
}
