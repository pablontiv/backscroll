import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { closeSync, createReadStream, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { gitRun } from './delivery.mjs';
import { publicationRelease } from './kit-admission.mjs';
import { oid } from './lane.mjs';
import { auditLaneNotices } from './notice-audit.mjs';
import { experimentChild } from './operational-dags.mjs';
import { auditRetention } from './retention.mjs';
import { directory, EXIT, KitError, lstat, options, pin, requireThat, run, text, withTemporaryDaguHome } from './runtime.mjs';
import { kitSourceCloneUrl, kitSourceRepo } from './source-repository.mjs';

const vendor = '.dagu/vendor/workflow-kit';
const kitSourceOrigin = new RegExp(
  String.raw`^(?:https://github\.com/|ssh://git@github\.com/|git@github\.com:)${RegExp.escape(kitSourceRepo)}(?:\.git)?/?$`, 'i');
const a4sMain = 'refs/remotes/origin/main';
const nodeScript = /\.[cm]?js$/;

export function packageGit(root, index = undefined) {
  return (args, input = undefined) => run('git', ['-c', 'core.fsmonitor=false', '-C', root, ...args], {
    input, stdio: ['pipe', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, HOME: process.env.HOME, GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0',
      ...(index ? { GIT_INDEX_FILE: index } : {}) },
  });
}

// Git supplies scoped diff paths when the base is a verified ancestor;
// otherwise the gate falls back to complete discovery.
function changedDaguFiles(root, base) {
  if (!base) return { valid: false, files: new Set() };
  try {
    const git = packageGit(root);
    const prefix = git(['rev-parse', '--show-prefix']);
    if (prefix.status !== 0 || prefix.stdout.toString() !== '\n') return { valid: false, files: new Set() };
    const commit = git(['--no-replace-objects', 'rev-parse', '--verify', '--end-of-options', `${base}^{commit}`]);
    const sha = commit.stdout.toString().trim();
    if (commit.status !== 0 || !oid.test(sha) ||
        git(['--no-replace-objects', 'merge-base', '--is-ancestor', sha, 'HEAD']).status !== 0) return { valid: false, files: new Set() };
    const diff = git(['--no-replace-objects', 'diff', '--name-only', '-z', '--no-renames', '--no-relative', '--no-ext-diff', sha, '--', '.dagu/']);
    const untracked = git(['ls-files', '--others', '-z', '--', '.dagu/']);
    if (diff.status !== 0 || untracked.status !== 0) return { valid: false, files: new Set() };
    const files = new Set([...diff.stdout.toString().split('\0'), ...untracked.stdout.toString().split('\0')].filter(Boolean));
    return { valid: true, files };
  } catch {
    // Missing Git, shallow history or an oversized diff falls back to full coverage.
    return { valid: false, files: new Set() };
  }
}

const isSharedDaguInfra = path =>
  path === '.dagu/lane.env' ||
  path === '.dagu/gate.sh' ||
  path === '.dagu/routing.json' ||
  path === '.dagu/isolated-tests.txt' ||
  path === '.dagu/attempt-step.sh' ||
  path === '.dagu/delivery.sh' ||
  path === '.dagu/next-issue.sh' ||
  path === '.dagu/queue-conformance-lifecycle.sh' ||
  path.startsWith('.dagu/vendor/') ||
  path.startsWith('.dagu/hooks/') ||
  path.startsWith('.dagu/bin/') ||
  path.startsWith('.dagu/lib/');

const isDagSpecPath = path => /^\.dagu\/[^/]+\.(?:test\.)?ya?ml$/.test(path);
const isDaguDocPath = path => path.startsWith('.dagu/') && path.endsWith('.md');

// Shared roots live in the factory, not alongside lane hooks. Dagu derives
// the entrypoint name from the filename, so also identify renamed copies by
// distinctive steps or, for single-step adapters, their actual dispatch.
const sharedRoots = new Map(Object.entries({
  dispatch: ['refresh_clones', 'rca_reconcile'], delivery: ['resolve_lane', 'reserve', 'route_settle'],
  job: ['resolve_lane_job', 'execute'],
  'delivery-next': [], escalation: ['select_work', 'route_work', 'collect_notices'],
  'dag-rca': ['collect', 'analyze', 'publish_retained'], 'dag-ladder': [],
  'issue-hygiene': ['collect', 'plan', 'apply'], 'lane-release': ['activate_or_recover', 'checkout'],
  'prepare-kit': [], 't3-notice': ['send', 'publish_receipt'], 't3-notice-collect': [],
}));
const adapterRoots = new Map([
  ['dag-ladder', /\/src\/escalation\.mjs["']?\s+legacy\b/],
  ['prepare-kit', /\/src\/prepare-kit\.mjs\b/],
  ['t3-notice-collect', /\bdag:\s*escalation\s+params:\s+KIND:\s*collect\b/],
]);
const migrationExceptions = new Set(['lane-triage', 'dag-rca-canary', 'selven', 'selven-experiment', 'antojea',
  'dotfiles-experiment', 'backscroll-experiment', 'homeserver-host-update', 'homeserver-mobile-runner-watch',
  'homeserver-thinpool-watch', 'homeserver-guest-os-watch', 'homeserver-dns-watch', 'homeserver-reconciliation-watch']);

function sharedDagCopy(path, yaml, lane) {
  const filename = path.slice('.dagu/'.length).replace(/\.ya?ml$/, '');
  const root = yaml.replace(/^\uFEFF/, '').split(/^---[\t ]*(?:#.*)?\r?$/m)
    .find(doc => doc.split(/\r?\n/).some(line => !/^[\t ]*(?:#.*)?$/.test(line))) ?? '';
  const name = /^name:\s*["']?([\w-]+)["']?\s*(?:#.*)?$/m.exec(root)?.[1];
  if (migrationExceptions.has(filename) && (!name || name === filename)) return;
  for (const identity of [filename, name]) if (sharedRoots.has(identity)) return identity;
  const ids = new Set([...root.matchAll(/^[\t ]*-\s+id:\s*["']?([\w-]+)["']?[\t ]*(?:#.*)?$/gm)].map(match => match[1]));
  for (const [shared, markers] of sharedRoots) {
    if (markers.length && markers.every(id => ids.has(id))) return shared;
  }
  for (const [shared, signature] of adapterRoots) if (signature.test(root)) return shared;
  // A lane-prefixed sub-DAG can provide the lane's hooks for a shared
  // root. Its prefix alone neither makes it a copy nor exempts its graph.
  if (lane && filename.startsWith(`${lane}-`) && (!name || name === filename)) return;
  return [...sharedRoots.keys()].find(shared => [filename, name].some(identity => identity?.endsWith(`-${shared}`)));
}

function checkExit(program, status, error = undefined, signal = undefined) {
  if (error || signal) throw new KitError(EXIT.unavailable,
    `Could not run ${program} (${error?.message ?? signal})`, { cause: error });
  if (status !== 0) throw new KitError(status === EXIT.unavailable ? EXIT.unavailable : EXIT.reject, `${program} failed (${status})`);
}

function isolatedTest(root, env, scratch, test) {
  return withTemporaryDaguHome(childEnv => runIsolatedTest(root, childEnv, scratch, test), env);
}

async function runIsolatedTest(root, env, scratch, { program, args }) {
  const stdout = openSync(join(scratch, 'stdout'), 'w');
  try {
    const stderr = openSync(join(scratch, 'stderr'), 'w');
    try {
      const child = spawn(program, args, { cwd: root, env, stdio: ['ignore', stdout, stderr] });
      let error;
      child.on('error', cause => { error = cause; });
      const [status, signal] = await new Promise(resolve => child.once('close', (...result) => resolve(result)));
      checkExit(program, status, error, signal);
    } finally { closeSync(stderr); }
  } finally { closeSync(stdout); }
}

async function runTests(root, env, tests, isolated, jobs, check) {
  for (let i = 0; i < tests.length;) {
    const { path, program, args } = tests[i];
    if (!isolated.has(path)) {
      check(program, args);
      i++;
      continue;
    }
    // Only consecutive independent tests can overlap. Both shared files and
    // the boundary between the changed and remaining tiers are barriers.
    const batch = [];
    while (batch.length < jobs && i < tests.length && isolated.has(tests[i].path)) batch.push(tests[i++]);
    const scratch = mkdtempSync(join(env.DAGU_HOME, 'test-batch-'));
    try {
      const dirs = batch.map((_, n) => join(scratch, String(n)));
      for (const dir of dirs) mkdirSync(dir);
      const results = await Promise.allSettled(batch.map((test, n) => isolatedTest(root, env, dirs[n], test)));
      // Reap the entire batch before reporting failure or removing its state.
      // Replay logs in plan order, preserving stdout and stderr separately.
      for (const [n, test] of batch.entries()) {
        console.log('==>', test.program, ...test.args);
        for (const [name, stream] of Object.entries({ stdout: process.stdout, stderr: process.stderr })) {
          const log = join(dirs[n], name);
          if (!lstat(log)) continue;
          for await (const chunk of createReadStream(log)) if (!stream.write(chunk)) await once(stream, 'drain');
        }
        const result = results[n];
        if (result.status === 'rejected') console.error(`${test.path}: ${result.reason.message}`);
      }
      const failure = results.find(result => result.status === 'rejected');
      if (failure) throw failure.reason;
    } finally { rmSync(scratch, { recursive: true, force: true }); }
  }
}

async function checkCandidate(root, expected, env, staged, base, jobs, allTests = false) {
  const fail = message => { throw new KitError(EXIT.reject, message); };
  const file = path => join(root, path);
  const notices = auditLaneNotices(root);
  if (!notices.ok) fail(notices.violations.map(({ file, line, reason }) => `${file}:${line}: ${reason}`).join('\n'));
  function check(program, args) {
    console.log('==>', program, ...args);
    const result = run(program, args, { cwd: root, env, stdio: ['ignore', 'inherit', 'inherit'] });
    checkExit(program, result.status);
  }
  function walk(dir, skip = new Set()) {
    const files = [];
    for (const name of readdirSync(file(dir)).sort()) {
      if (skip.has(name)) continue;
      const path = join(dir, name);
      const stat = lstat(file(path));
      if (stat.isDirectory()) files.push(...walk(path));
      else if (stat.isFile()) files.push(path);
      else fail(`Not a regular file or directory: ${path}`);
    }
    return files;
  }
  for (const dir of ['.dagu', '.dagu/vendor', vendor]) {
    if (!lstat(file(dir))?.isDirectory()) fail(`Missing or symlinked directory: ${dir}`);
  }
  const files = walk(vendor);
  const version = `${vendor}/VERSION`;
  const manifest = `${vendor}/SHA256SUMS`;
  const lane = '.dagu/lane.env';
  if (!lstat(file(lane))?.isFile()) fail('Missing or symlinked .dagu/lane.env');
  const laneEnv = readFileSync(file(lane), 'utf8');
  // Read KIT_VERSION exactly as .dagu/gate.sh does: one raw, unquoted line.
  const pins = laneEnv.split('\n').filter(line => line.startsWith('KIT_VERSION='));
  if (pins.length !== 1) fail('.dagu/lane.env must set KIT_VERSION exactly once');
  const KIT_VERSION = pins[0].slice('KIT_VERSION='.length);
  if (!pin.test(KIT_VERSION)) fail('Invalid KIT_VERSION in .dagu/lane.env');
  if (expected && KIT_VERSION !== expected) fail('Candidate KIT_VERSION does not match the trusted pin');
  if (staged && parseEnv(laneEnv).KIT_VERSION !== KIT_VERSION) fail('Conflicting KIT_VERSION assignment');

  const hooks = ['.dagu/hooks/gate-code.sh'];
  // Use the delivery engine's dotenv semantics without loading host paths.
  if (parseEnv(laneEnv).EXPERIMENT_INLINE === 'true') hooks.push('.dagu/hooks/experiment.sh');
  for (const hook of hooks) {
    if (!lstat(file('.dagu/hooks'))?.isDirectory() || !lstat(file(hook))?.isFile()) {
      fail(`Required lane hook must be a regular non-symlink file: ${hook}`);
    }
  }

  if (!files.includes(version) || readFileSync(file(version), 'utf8') !== `${KIT_VERSION}\n`) {
    fail('workflow-kit VERSION does not match .dagu/lane.env KIT_VERSION');
  }
  if (!files.includes(manifest)) fail('Missing workflow-kit SHA256SUMS');
  const sums = readFileSync(file(manifest), 'utf8');
  const entries = sums.trimEnd().split('\n').map(line => {
    const match = /^[a-f0-9]{64}  (\.dagu\/vendor\/workflow-kit\/[A-Za-z0-9_./-]+)$/.exec(line);
    if (!match) fail('Malformed workflow-kit SHA256SUMS entry');
    return match[1];
  });
  const required = ['VERSION', 'cli.mjs', 'bin/pi'].map(path => `${vendor}/${path}`);
  const listed = new Set(entries);
  if (!required.every(path => listed.has(path)) || entries.length !== listed.size ||
      listed.has(manifest) || files.length !== listed.size + 1 || files.some(path => path !== manifest && !listed.has(path))) {
    fail('workflow-kit SHA256SUMS must cover the entire vendor tree');
  }
  if (staged) {
    const canonical = files.filter(path => path !== manifest).sort().map(path =>
      `${createHash('sha256').update(readFileSync(file(path))).digest('hex')}  ${path}\n`).join('');
    if (sums !== canonical) fail('workflow-kit SHA256SUMS does not match the canonical manifest');
    if ([manifest, version].some(path => (lstat(file(path)).mode & 0o7777) !== 0o644)) {
      fail('workflow-kit VERSION and SHA256SUMS must have mode 0644');
    }
  } else check('sha256sum', ['-c', manifest]);
  // A byte manifest cannot catch a lost executable bit on the Pi shim.
  if (!(lstat(file(`${vendor}/bin/pi`)).mode & 0o111)) fail('Vendored bin/pi is not executable');

  const scripts = walk('.dagu', new Set(['state', 'worktrees']));
  const allDags = scripts.filter(path => /^\.dagu\/[^/]+\.ya?ml$/.test(path) && !/\.test\.ya?ml$/.test(path));
  // The vendored gate runs in consumers without the factory checkout.
  const laneName = parseEnv(laneEnv).LANE_NAME;
  const retention = allDags.flatMap(path => {
    const yaml = readFileSync(file(path), 'utf8');
    const shared = sharedDagCopy(path, yaml, laneName);
    if (shared) fail(`${path}: use the shared ${shared} DAG instead of copying it into the lane`);
    return auditRetention(yaml).map(({ line, reason }) => `${path}:${line}: ${reason}`);
  });
  if (retention.length) fail(retention.join('\n'));
  for (const path of allDags.filter(path => /-experiment\.ya?ml$/.test(path) && !experimentChild(file(path)))) {
    const [dag, ...children] = readFileSync(file(path), 'utf8').split(/^---[\t ]*\r?$/m);
    const steps = new Map(dag.split(/^  - id: /m).slice(1).map(block => {
      const newline = block.indexOf('\n');
      return [block.slice(0, newline).trim(), block.slice(newline)];
    }));
    const runs = (id, cmd) => steps.get(id)?.includes(`recover ${cmd}`);
    const models = ['l1', 'l2'].every(id => /^    action: harness\.run\s*$/m.test(steps.get(id) ?? '') &&
      runs(`stage_${id}`, 'experiment-stage') && runs(`route_${id}`, 'experiment-route'));
    const handler = dag.split(/^  failure:\s*$/m)[1]?.split(/^  \w+:/m)[0] ?? '';
    const report = /^      dag: ([\w-]+-report-failure)\s*$/m.exec(handler)?.[1];
    const failureChild = report && children.some(doc =>
      new RegExp(`^name: ${report}$`, 'm').test(doc) && /stall failed\b/.test(doc));
    if (!models || !runs('recovery_start', 'experiment-start') || !runs('wait', 'wait') || !runs('l3', 'l3') ||
        !steps.get('publish_verdict')?.includes('PASS|FAIL|INCONCLUSIVE') || !failureChild ||
        !/^    action: dag\.run\s*$/m.test(handler) || /\bexperiment (?:escalate|infrastructure)\b/.test(dag)) {
      fail(`${path}: port the experiment ladder and stall failure handler from lib/templates/lane-experiment.yaml`);
    }
  }
  const changed = changedDaguFiles(root, base);
  const changedTestFiles = [...changed.files].filter(path => path.startsWith('.dagu/tests/'));
  const changedOtherNonDocNonDag = [...changed.files].some(path =>
    !path.startsWith('.dagu/tests/') && !isDagSpecPath(path) && !isDaguDocPath(path));
  const fullScope = !changed.valid || allTests || staged || changed.files.size === 0 ||
    [...changed.files].some(isSharedDaguInfra) ||
    (changedOtherNonDocNonDag && changedTestFiles.length === 0);

  const first = scripts.filter(path => changed.files.has(path));
  const rest = scripts.filter(path => !changed.files.has(path));
  // A misplaced JS helper can pass --check but fail when loaded by --test.
  // Probe changed JS before other changed suites, not just before unchanged ones.
  const syntaxTargets = fullScope ? [...first, ...rest] : first;
  for (const path of syntaxTargets) {
    if (path.endsWith('.sh') || /^\.dagu\/(?:bin|vendor\/workflow-kit\/bin)\//.test(path)) check('bash', ['-n', path]);
    if (nodeScript.test(path)) check(process.execPath, ['--check', path]);
  }
  const list = '.dagu/isolated-tests.txt';
  const isolated = scripts.includes(list)
    ? new Set(readFileSync(file(list), 'utf8').split(/\r?\n/))
    : new Set(scripts.filter(path => path.startsWith('.dagu/tests/')));
  if (allTests) {
    const testTiers = [first.filter(path => nodeScript.test(path)), first.filter(path => !nodeScript.test(path)), rest];
    for (const tier of testTiers) {
      const tests = tier.filter(path => path.startsWith('.dagu/tests/')).flatMap(path => {
        if (path.endsWith('.sh')) return [{ path, program: 'bash', args: [path] }];
        if (nodeScript.test(path)) return [{ path, program: process.execPath, args: ['--test', path] }];
        if (lstat(file(path)).mode & 0o111) return [{ path, program: `./${path}`, args: [] }];
        return [];
      });
      await runTests(root, env, tests, isolated, jobs, check);
    }
  }
  const dags = fullScope
    ? allDags
    : allDags.filter(dag =>
        changed.files.has(dag) ||
        ['yaml', 'yml'].some(ext => changed.files.has(dag.replace(/\.ya?ml$/, `.test.${ext}`))));
  for (const dag of dags) {
    check('dagu', ['validate', dag]);
    check('dagu', ['dry', dag]);
    if (allTests && ['yaml', 'yml'].some(ext => scripts.includes(dag.replace(/\.ya?ml$/, `.test.${ext}`)))) check('dagu', ['test', dag]);
  }
}

// The delivery engine supplies the lane identity from its frozen config. For
// direct invocations, recognize the canonical A4S origin (HTTPS or SSH).
export function isA4sLane(root, laneRepo = undefined) {
  if (laneRepo !== undefined) return laneRepo.toLowerCase() === kitSourceRepo.toLowerCase();
  const origin = packageGit(root)(['config', '--local', '--get', 'remote.origin.url']);
  return origin.status === 0 && kitSourceOrigin.test(origin.stdout.toString('utf8').trim());
}

function pinnedPackageMismatch(root, base, laneRepo, source, publication) {
  const pins = readFileSync(join(root, '.dagu/lane.env'), 'utf8').split('\n').filter(line => line.startsWith('KIT_VERSION='));
  const candidate = pins.length === 1 ? pins[0].slice('KIT_VERSION='.length) : '';
  const sha = pin.exec(candidate)?.[1];
  if (!sha) return 'Invalid KIT_VERSION in .dagu/lane.env';
  const a4s = isA4sLane(root, laneRepo);
  if (a4s && !source) {
    return comparePackage(root, packageGit(root), sha, base, `the base ${base}`, false);
  }
  const scratch = mkdtempSync(join(tmpdir(), 'workflow-kit-package-'));
  try {
    const git = packageGit(scratch);
    requireThat(git(['init', '--bare', '--object-format=sha1']).status === 0, 'Could not initialize temporary A4S repository', EXIT.unavailable);
    // Only trusted inputs choose the source/ref; never fetch the candidate pin.
    // Use a scratch object store because applying lane patches can write blobs.
    const ref = source ? 'refs/workflow-kit/approved-publication' : a4sMain;
    const fetch = gitRun(scratch, ['fetch', '--no-tags', '--no-auto-maintenance', '--', source ?? kitSourceCloneUrl,
      `${publication ?? 'refs/heads/main'}:${ref}`], { stdio: ['ignore', 'pipe', 'pipe'] });
    requireThat(fetch.status === 0, source ? 'Could not read the approved staged workflow-kit publication' :
      `Could not fetch A4S main: ${fetch.stderr.toString('utf8').trim()}`, EXIT.unavailable);
    if (source && publicationRelease(scratch, publication).sha !== sha) return 'Candidate pin differs from the approved staged release';
    return comparePackage(root, git, sha, ref, source ? 'the approved staged publication' : 'A4S main', !a4s, Boolean(source));
  } finally {
    try { rmSync(scratch, { recursive: true, force: true }); }
    catch (error) {
      console.warn(`workflow-kit dagu-gate: could not clean up temporary A4S repository ${scratch}: ${error.message}`);
    }
  }
}

function comparePackage(root, git, sha, ref, refLabel, applyLanePatches, staged = false) {
  if (git(['cat-file', '-t', sha]).stdout.toString('utf8').trim() !== 'commit' ||
      git(['merge-base', '--is-ancestor', sha, ref]).status !== 0) {
    return `Pinned commit ${sha} is not reachable from ${refLabel}`;
  }
  const source = 'packages/workflow-kit';
  const tree = git(['ls-tree', '-r', '-z', '--full-tree', sha, '--', `${source}/cli.mjs`, `${source}/bin`, `${source}/lib`]);
  if (tree.status !== 0) return `Could not read ${source} at ${sha}`;
  const expected = new Map();
  for (const entry of tree.stdout.toString('utf8').split('\0').filter(Boolean)) {
    const match = /^(100644|100755) blob ([0-9a-f]{40})\t(.+)$/.exec(entry);
    if (!match) return `Unsupported entry in ${source} at ${sha}: ${entry}`;
    expected.set(match[3].slice(source.length + 1), { mode: match[1], blob: match[2] });
  }
  if (!expected.has('cli.mjs') || !expected.has('bin/pi')) return `No workflow-kit distribution in ${source} at ${sha}`;
  if (applyLanePatches) {
    const mismatch = patchExpectedPackage(root, git, expected);
    if (mismatch) return mismatch;
  }
  const vendorRoot = join(root, vendor);
  const walk = (dir, prefix = '') => readdirSync(dir).sort().flatMap(name => {
    const stat = lstat(join(dir, name));
    return stat?.isDirectory() ? walk(join(dir, name), `${prefix}${name}/`) : [`${prefix}${name}`];
  });
  const copies = walk(vendorRoot).filter(path => path !== 'VERSION' && path !== 'SHA256SUMS');
  if (copies.length !== expected.size || copies.some(path => !expected.has(path))) return `Vendored kit and ${source} at ${sha} have different file sets`;
  for (const path of copies) {
    const stat = lstat(join(vendorRoot, path));
    if (!stat?.isFile()) return `Not a regular file: .dagu/vendor/workflow-kit/${path}`;
    const bytes = readFileSync(join(vendorRoot, path));
    const blob = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    const { mode, blob: want } = /** @type {{mode: string, blob: string}} */ (expected.get(path));
    const modeMatches = staged ? (stat.mode & 0o7777) === parseInt(mode.slice(3), 8)
      : (mode === '100755') === Boolean(stat.mode & 0o111);
    if (blob !== want || !modeMatches) return `Vendored kit differs from ${source} at ${sha}: ${path}`;
  }
  return '';
}

export function patchExpectedPackage(root, git, expected) {
  const dir = join(root, '.dagu/vendor');
  const patches = (lstat(dir) ? readdirSync(dir) : []).filter(name => /^workflow-kit-.*\.patch$/.test(name)).sort();
  if (!patches.length) return '';
  // Apply in the scratch index, not in either checkout. The gate verifies
  // the generated VERSION and SHA256SUMS separately from the runtime files.
  const index = [...expected].map(([path, { mode, blob }]) => `${mode} ${blob}\t${vendor}/${path}\0`).join('');
  requireThat(git(['update-index', '-z', '--index-info'], index).status === 0, 'Could not stage pinned workflow-kit files', EXIT.unavailable);
  for (const name of patches) {
    const path = join(dir, name);
    const patch = git(['apply', '--cached', '--whitespace=nowarn', `--exclude=${vendor}/VERSION`,
      `--exclude=${vendor}/SHA256SUMS`, `--include=${vendor}/**`, '--', path]);
    if (patch.status !== 0) return `Could not apply workflow-kit patch ${name}: ${patch.stderr.toString('utf8').trim()}`;
  }
  const staged = git(['ls-files', '--stage', '-z']);
  requireThat(staged.status === 0, 'Could not read patched workflow-kit files', EXIT.unavailable);
  expected.clear();
  for (const entry of staged.stdout.toString('utf8').split('\0').filter(Boolean)) {
    const match = /^(100644|100755) ([0-9a-f]{40}) 0\t(.+)$/.exec(entry);
    if (!match || !match[3].startsWith(`${vendor}/`)) return `Unsupported entry in patched workflow-kit: ${entry}`;
    expected.set(match[3].slice(vendor.length + 1), { mode: match[1], blob: match[2] });
  }
  return '';
}

export async function daguGate(args) {
  const { values } = options(args, { repo: { type: 'string' }, version: { type: 'string' }, base: { type: 'string' },
    'test-jobs': { type: 'string' }, 'lane-repo': { type: 'string' },
    'all-tests': { type: 'boolean' },
    'verify-package': { type: 'boolean' }, 'allow-kit-upgrade': { type: 'boolean' },
    'release-source': { type: 'string' }, 'release-publication': { type: 'string' } });
  const root = resolve(values.repo ?? process.cwd());
  const version = values.version ?? process.env.A4S_WORKFLOW_KIT_VERSION;
  requireThat(typeof version === 'string' && pin.test(version), 'dagu-gate [--repo DIR] --version {a4s,lane}@SHA (or A4S_WORKFLOW_KIT_VERSION) [--base REF] [--test-jobs N] [--all-tests] [--verify-package [--lane-repo OWNER/REPO]]');
  requireThat(!values['allow-kit-upgrade'] || values['verify-package'], '--allow-kit-upgrade requires --verify-package');
  requireThat(!values['verify-package'] || text(values.base), '--verify-package requires --base');
  const source = values['release-source'];
  const publication = values['release-publication'];
  requireThat(source === undefined && publication === undefined ||
    source && isAbsolute(source) && publication && oid.test(publication) && values['verify-package'],
  'Staged release verification requires an absolute --release-source, full --release-publication and --verify-package');
  const jobs = values['test-jobs'] ?? process.env.A4S_DAGU_TEST_JOBS ?? '4';
  requireThat(/^[1-8]$/.test(jobs), 'Dagu test jobs must be an integer from 1 through 8');
  directory(root);
  try {
    await withTemporaryDaguHome(env => checkCandidate(root, values['allow-kit-upgrade'] && !source ? '' : version,
      env, Boolean(source), values.base, Number(jobs), Boolean(values['all-tests'])));
    if (values['verify-package']) {
      const mismatch = pinnedPackageMismatch(root, /** @type {string} */ (values.base), values['lane-repo'], source, publication);
      if (mismatch) throw new KitError(EXIT.reject, mismatch);
    }
  } catch (error) {
    console.error(`workflow-kit dagu-gate: ${error.message}`);
    return error.status === EXIT.reject ? EXIT.reject : EXIT.unavailable;
  }
  return EXIT.pass;
}
