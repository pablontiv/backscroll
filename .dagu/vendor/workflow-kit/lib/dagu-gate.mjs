import { resolve } from 'node:path';
import { directory, EXIT, options, pin, requireThat, run } from './runtime.mjs';

// This function runs as an inline module so the trusted launcher need not be
// mounted inside the candidate sandbox. Do not import code from the candidate.
async function isolatedGate(expected) {
  const { spawnSync } = await import('node:child_process');
  const fs = await import('node:fs');
  const { join } = await import('node:path');
  const home = fs.mkdtempSync('/tmp/workflow-kit-dagu-');
  // Do not inherit Dagu context, config, XDG paths or live service credentials.
  const env = { PATH: process.env.PATH, HOME: home, TMPDIR: home, DAGU_HOME: join(home, 'dagu'), GIT_CONFIG_GLOBAL: '/dev/null' };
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
    if (!files.includes(version) || fs.readFileSync(version, 'utf8') !== `${expected}\n`) fail('Unexpected workflow-kit VERSION');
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
  const { values } = options(args, { repo: { type: 'string' }, version: { type: 'string' } });
  const root = resolve(values.repo ?? process.cwd());
  const version = values.version ?? process.env.A4S_WORKFLOW_KIT_VERSION;
  requireThat(typeof version === 'string' && pin.test(version),
    'dagu-gate [--repo DIR] --version a4s@SHA (or A4S_WORKFLOW_KIT_VERSION)');
  directory(root);
  const source = `await (${isolatedGate.toString()})(process.argv[1]);`;
  const { status } = run('sbx', ['agent-exp', '--', 'node', '--input-type=module', '-e', source, version], {
    cwd: root, stdio: ['ignore', 'inherit', 'inherit'], env: { PATH: process.env.PATH, HOME: process.env.HOME },
  });
  return status === EXIT.pass || status === EXIT.reject ? status : EXIT.unavailable;
}
