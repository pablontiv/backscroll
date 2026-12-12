import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { directory, EXIT, KitError, lstat, options, pin, requireThat, run, text, withTemporaryDaguHome } from './runtime.mjs';

function checkCandidate(root, expected, env) {
  const fail = message => { throw new KitError(EXIT.reject, message); };
  const file = path => join(root, path);
  function check(program, args) {
    console.log('==>', program, ...args);
    const result = run(program, args, { cwd: root, env, stdio: ['ignore', 'inherit', 'inherit'] });
    if (result.status !== 0) fail(`${program} failed (${result.status})`);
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
  const vendor = '.dagu/vendor/workflow-kit';
  for (const dir of ['.dagu', '.dagu/vendor', vendor]) {
    if (!lstat(file(dir))?.isDirectory()) fail(`Missing or symlinked directory: ${dir}`);
  }
  const files = walk(vendor);
  const version = `${vendor}/VERSION`;
  const manifest = `${vendor}/SHA256SUMS`;
  const lane = '.dagu/lane.env';
  if (!lstat(file(lane))?.isFile()) fail('Missing or symlinked .dagu/lane.env');
  // Read KIT_VERSION exactly as .dagu/gate.sh does: one raw, unquoted line.
  const pins = readFileSync(file(lane), 'utf8').split('\n').filter(line => line.startsWith('KIT_VERSION='));
  if (pins.length !== 1) fail('.dagu/lane.env must set KIT_VERSION exactly once');
  const KIT_VERSION = pins[0].slice('KIT_VERSION='.length);
  if (!pin.test(KIT_VERSION)) fail('Invalid KIT_VERSION in .dagu/lane.env');
  if (expected && KIT_VERSION !== expected) fail('Candidate KIT_VERSION does not match the trusted pin');
  if (!files.includes(version) || readFileSync(file(version), 'utf8') !== `${KIT_VERSION}\n`) {
    fail('workflow-kit VERSION does not match .dagu/lane.env KIT_VERSION');
  }
  if (!files.includes(manifest)) fail('Missing workflow-kit SHA256SUMS');
  const entries = readFileSync(file(manifest), 'utf8').trimEnd().split('\n').map(line => {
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
  check('sha256sum', ['-c', manifest]);
  // A byte manifest cannot catch a lost executable bit on the Pi shim.
  if (!(lstat(file(`${vendor}/bin/pi`)).mode & 0o111)) fail('Vendored bin/pi is not executable');

  const scripts = walk('.dagu', new Set(['state', 'worktrees']));
  for (const path of scripts) {
    if (path.endsWith('.sh') || /^\.dagu\/(?:bin|vendor\/workflow-kit\/bin)\//.test(path)) check('bash', ['-n', path]);
    if (/\.[cm]?js$/.test(path)) check(process.execPath, ['--check', path]);
  }
  for (const test of scripts.filter(path => path.startsWith('.dagu/tests/'))) {
    if (test.endsWith('.sh')) check('bash', [test]);
    else if (/\.[cm]?js$/.test(test)) check(process.execPath, ['--test', test]);
    else if (lstat(file(test)).mode & 0o111) check(`./${test}`, []);
  }
  const dags = scripts.filter(path => /^\.dagu\/[^/]+\.ya?ml$/.test(path) && !/\.test\.ya?ml$/.test(path));
  for (const dag of dags) {
    check('dagu', ['validate', dag]);
    check('dagu', ['dry', dag]);
    if (['yaml', 'yml'].some(ext => scripts.includes(dag.replace(/\.ya?ml$/, `.test.${ext}`)))) check('dagu', ['test', dag]);
  }
}

// A4S consumes the kit by version, like any lane: a re-vendor must match the
// package at the pinned commit on the base, never the candidate's own source.
function pinnedPackageMismatch(root, base) {
  const pins = readFileSync(join(root, '.dagu/lane.env'), 'utf8').split('\n').filter(line => line.startsWith('KIT_VERSION='));
  const candidate = pins.length === 1 ? pins[0].slice('KIT_VERSION='.length) : '';
  if (!pin.test(candidate)) return 'Invalid KIT_VERSION in .dagu/lane.env';
  const sha = candidate.slice('a4s@'.length);
  const git = gitArgs => run('git', ['-c', 'core.fsmonitor=false', '-C', root, ...gitArgs], { env: { PATH: process.env.PATH, HOME: process.env.HOME, GIT_CONFIG_GLOBAL: '/dev/null' } });
  if (git(['cat-file', '-e', `${sha}^{commit}`]).status !== 0) return `Pinned commit ${sha} is not in the repository`;
  if (git(['merge-base', '--is-ancestor', sha, base]).status !== 0) return `Pinned commit ${sha} is not on the base ${base}`;
  const source = 'packages/workflow-kit';
  const tree = git(['ls-tree', '-r', '-z', '--full-tree', sha, '--', `${source}/cli.mjs`, `${source}/bin`, `${source}/lib`]);
  if (tree.status !== 0) return `Could not read ${source} at ${sha}`;
  const expected = new Map();
  for (const entry of tree.stdout.toString('utf8').split('\0').filter(Boolean)) {
    const match = /^(100644|100755) blob ([0-9a-f]{40})\t(.+)$/.exec(entry);
    if (!match) return `Unsupported entry in ${source} at ${sha}: ${entry}`;
    expected.set(match[3].slice(source.length + 1), { mode: match[1], blob: match[2] });
  }
  const vendor = join(root, '.dagu/vendor/workflow-kit');
  const walk = (dir, prefix = '') => readdirSync(dir).sort().flatMap(name => {
    const stat = lstat(join(dir, name));
    return stat?.isDirectory() ? walk(join(dir, name), `${prefix}${name}/`) : [`${prefix}${name}`];
  });
  const copies = walk(vendor).filter(path => path !== 'VERSION' && path !== 'SHA256SUMS');
  if (copies.length !== expected.size || copies.some(path => !expected.has(path))) return `Vendored kit and ${source} at ${sha} have different file sets`;
  for (const path of copies) {
    const stat = lstat(join(vendor, path));
    if (!stat?.isFile()) return `Not a regular file: .dagu/vendor/workflow-kit/${path}`;
    const bytes = readFileSync(join(vendor, path));
    const blob = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    const { mode, blob: want } = /** @type {{mode: string, blob: string}} */ (expected.get(path));
    if (blob !== want || (mode === '100755') !== Boolean(stat.mode & 0o111)) return `Vendored kit differs from ${source} at ${sha}: ${path}`;
  }
  return '';
}

export function daguGate(args) {
  const { values } = options(args, { repo: { type: 'string' }, version: { type: 'string' }, base: { type: 'string' },
    'verify-package': { type: 'boolean' }, 'allow-kit-upgrade': { type: 'boolean' } });
  const root = resolve(values.repo ?? process.cwd());
  const version = values.version ?? process.env.A4S_WORKFLOW_KIT_VERSION;
  requireThat(typeof version === 'string' && pin.test(version), 'dagu-gate [--repo DIR] --version a4s@SHA (or A4S_WORKFLOW_KIT_VERSION) [--verify-package --base REF]');
  requireThat(!values['allow-kit-upgrade'] || values['verify-package'], '--allow-kit-upgrade requires --verify-package');
  requireThat(!values['verify-package'] || text(values.base), '--verify-package requires --base');
  directory(root);
  try {
    withTemporaryDaguHome(env => checkCandidate(root, values['allow-kit-upgrade'] ? '' : version, env));
  } catch (error) {
    console.error(`workflow-kit dagu-gate: ${error.message}`);
    return error.status === EXIT.reject ? EXIT.reject : EXIT.unavailable;
  }
  if (values['verify-package']) {
    // Compare against the pinned package after verifying the vendor manifest.
    const mismatch = pinnedPackageMismatch(root, /** @type {string} */ (values.base));
    if (mismatch) {
      console.error(`workflow-kit dagu-gate: ${mismatch}`);
      return EXIT.reject;
    }
  }
  return EXIT.pass;
}
