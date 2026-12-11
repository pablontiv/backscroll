import { resolve } from 'node:path';
import { directory, EXIT, options, pin, requireThat, run } from './runtime.mjs';

// This function runs as an inline module so the trusted launcher need not be
// mounted inside the candidate sandbox. Do not import code from the candidate.
async function isolatedGate(pinPattern, expected, verifyPackage) {
  const { spawnSync } = await import('node:child_process');
  const fs = await import('node:fs');
  const { delimiter, join, resolve } = await import('node:path');
  const originalHome = process.env.HOME;
  let path = process.env.PATH;
  if (originalHome) {
    const daguDir = resolve(originalHome, '.local/opt/dagu');
    const dagu = join(daguDir, 'dagu');
    try {
      if (fs.statSync(dagu).isFile()) {
        fs.accessSync(dagu, fs.constants.X_OK);
        path = path === undefined ? daguDir : `${daguDir}${delimiter}${path}`;
      }
    } catch { /* Keep using the inherited PATH. */ }
  }
  const home = fs.mkdtempSync('/tmp/workflow-kit-dagu-');
  // Do not inherit Dagu context, config, XDG paths or live service credentials.
  const env = { PATH: path, HOME: home, TMPDIR: home, DAGU_HOME: join(home, 'dagu'), GIT_CONFIG_GLOBAL: '/dev/null' };
  function fail(message, status = 10) {
    throw Object.assign(new Error(message), { status });
  }
  function check(program, args) {
    console.log('==>', program, ...args);
    const result = spawnSync(program, args, { env, stdio: 'inherit' });
    if (result.error || result.signal || [126, 127].includes(result.status)) fail(`Could not run ${program}`, 69);
    if (result.status !== 0) fail(`${program} failed (${result.status})`);
  }
  function walk(dir, skip = new Set()) {
    const files = [];
    for (const name of fs.readdirSync(dir).sort()) {
      if (skip.has(name)) continue;
      const path = join(dir, name);
      const stat = fs.lstatSync(path);
      if (stat.isDirectory()) files.push(...walk(path));
      else if (stat.isFile()) files.push(path);
      else fail(`Not a regular file or directory: ${path}`);
    }
    return files;
  }
  try {
    const vendor = '.dagu/vendor/workflow-kit';
    for (const dir of ['.dagu', '.dagu/vendor', vendor]) {
      if (!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) fail(`Missing or symlinked directory: ${dir}`);
    }
    const files = walk(vendor);
    const version = `${vendor}/VERSION`;
    const manifest = `${vendor}/SHA256SUMS`;
    const lane = '.dagu/lane.env';
    if (!fs.lstatSync(lane, { throwIfNoEntry: false })?.isFile()) fail('Missing or symlinked .dagu/lane.env');
    // Read KIT_VERSION exactly as .dagu/gate.sh does: one raw, unquoted line.
    const pins = fs.readFileSync(lane, 'utf8').split('\n').filter(line => line.startsWith('KIT_VERSION='));
    if (pins.length !== 1) fail('.dagu/lane.env must set KIT_VERSION exactly once');
    const KIT_VERSION = pins[0].slice('KIT_VERSION='.length);
    if (!new RegExp(pinPattern).test(KIT_VERSION)) fail('Invalid KIT_VERSION in .dagu/lane.env');
    if (expected && KIT_VERSION !== expected) fail('Candidate KIT_VERSION does not match the trusted pin');
    if (!files.includes(version) || fs.readFileSync(version, 'utf8') !== `${KIT_VERSION}\n`) {
      fail('workflow-kit VERSION does not match .dagu/lane.env KIT_VERSION');
    }
    if (!files.includes(manifest)) fail('Missing workflow-kit SHA256SUMS');
    const entries = fs.readFileSync(manifest, 'utf8').trimEnd().split('\n').map(line => {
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
    if (!(fs.lstatSync(`${vendor}/bin/pi`).mode & 0o111)) fail('Vendored bin/pi is not executable');

    if (verifyPackage) {
      // Match the distribution installed by sync.mjs, not package metadata or tests.
      const source = 'packages/workflow-kit';
      for (const dir of ['packages', source, `${source}/bin`, `${source}/lib`]) {
        if (!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) fail(`Missing or symlinked directory: ${dir}`);
      }
      const cli = `${source}/cli.mjs`;
      if (!fs.lstatSync(cli, { throwIfNoEntry: false })?.isFile()) fail(`Missing or symlinked file: ${cli}`);
      const distribution = [cli, ...walk(`${source}/bin`), ...walk(`${source}/lib`)];
      if (distribution.length !== files.length - 2) fail('workflow-kit package and vendor file sets differ');
      for (const path of distribution) {
        const relative = path.slice(source.length + 1);
        const copy = `${vendor}/${relative}`;
        if (!listed.has(copy) || !fs.readFileSync(path).equals(fs.readFileSync(copy)) ||
            Boolean(fs.statSync(path).mode & 0o111) !== Boolean(fs.statSync(copy).mode & 0o111)) {
          fail(`workflow-kit package and vendor differ: ${relative}`);
        }
      }
    }

    const scripts = walk('.dagu', new Set(['state', 'worktrees']));
    for (const path of scripts) {
      if (path.endsWith('.sh') || /^\.dagu\/(?:bin|vendor\/workflow-kit\/bin)\//.test(path)) check('bash', ['-n', path]);
      if (/\.[cm]?js$/.test(path)) check(process.execPath, ['--check', path]);
    }
    for (const test of scripts.filter(path => path.startsWith('.dagu/tests/'))) {
      if (test.endsWith('.sh')) check('bash', [test]);
      else if (/\.[cm]?js$/.test(test)) check(process.execPath, ['--test', test]);
      else if (fs.lstatSync(test).mode & 0o111) check(`./${test}`, []);
    }
    const dags = scripts.filter(path => /^\.dagu\/[^/]+\.ya?ml$/.test(path) && !/\.test\.ya?ml$/.test(path));
    for (const dag of dags) {
      check('dagu', ['validate', dag]);
      check('dagu', ['dry', dag]);
      if (['yaml', 'yml'].some(ext => scripts.includes(dag.replace(/\.ya?ml$/, `.test.${ext}`)))) check('dagu', ['test', dag]);
    }
  } catch (error) {
    console.error(`workflow-kit dagu-gate: ${error.message}`);
    process.exitCode = error.status ?? 69;
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
}

export function daguGate(args) {
  const { values } = options(args, { repo: { type: 'string' }, version: { type: 'string' },
    'verify-package': { type: 'boolean' }, 'allow-kit-upgrade': { type: 'boolean' } });
  const root = resolve(values.repo ?? process.cwd());
  const version = values.version ?? process.env.A4S_WORKFLOW_KIT_VERSION;
  requireThat(typeof version === 'string' && pin.test(version), 'dagu-gate [--repo DIR] --version a4s@SHA (or A4S_WORKFLOW_KIT_VERSION)');
  requireThat(!values['allow-kit-upgrade'] || values['verify-package'], '--allow-kit-upgrade requires --verify-package');
  directory(root);
  const source = `await (${isolatedGate.toString()})(process.argv[1], process.argv[2], process.argv[3] === 'true');`;
  const { status } = run('sbx', ['agent-exp', '--', 'node', '--input-type=module', '-e', source,
    pin.source, values['allow-kit-upgrade'] ? '' : version, String(Boolean(values['verify-package']))], {
    cwd: root, stdio: ['ignore', 'inherit', 'inherit'], env: { PATH: process.env.PATH, HOME: process.env.HOME },
  });
  return status === EXIT.pass || status === EXIT.reject ? status : EXIT.unavailable;
}
