import { spawnSync } from 'node:child_process';
import { accessSync, chmodSync, constants, closeSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

export const EXIT = Object.freeze({ pass: 0, reject: 10, baseMoved: 11, ineligible: 12, usage: 64, malformed: 65, unavailable: 69, bashIdle: 70, transient: 75, deadline: 124 });

export class KitError extends Error {
  constructor(status, message, options = undefined) {
    super(message, options);
    this.status = status;
  }
}
/** @param {number} [status] */
export function requireThat(condition, message, status = EXIT.usage) {
  if (!condition) throw new KitError(status, message);
}
/**
 * @template {Record<string, {type: 'string' | 'boolean'}>} T
 * @param {string[]} args
 * @param {T} definitions
 * @returns {{values: {[K in keyof T]?: T[K]['type'] extends 'string' ? string : boolean}, positionals: string[]}}
 */
export function options(args, definitions, allowPositionals = false) {
  try { return /** @type {any} */ (parseArgs({ args, options: definitions, allowPositionals })); }
  catch (error) { throw new KitError(EXIT.usage, error.message); }
}
export async function main(action) {
  try { process.exitCode = (await action()) ?? EXIT.pass; }
  catch (error) {
    console.error(`workflow-kit: ${error.message}`);
    process.exitCode = error instanceof KitError ? error.status : EXIT.unavailable;
  }
}

/** @param {Omit<import('node:child_process').SpawnSyncOptions, 'encoding'>} overrides */
export function run(program, args, overrides = {}) {
  const result = spawnSync(program, args, { stdio: ['ignore', 'pipe', 'inherit'],
    maxBuffer: 64 * 1024 * 1024, ...overrides });
  if (result.error || result.signal) throw new KitError(EXIT.unavailable,
    `Could not run ${program} (${result.error?.message ?? result.signal})`, { cause: result.error });
  return result;
}
/** @param {number} [failure] */
export function checked(program, args, failure = EXIT.unavailable, overrides = undefined) {
  return checkedBytes(program, args, failure, overrides)?.toString('utf8');
}
/** @param {number} failure */
export function checkedBytes(program, args, failure, overrides = undefined) {
  const result = run(program, args, overrides);
  if (result.status !== 0) {
    const stderr = result.stderr?.toString('utf8').trimEnd().slice(-2000);
    throw new KitError(failure, `${program} failed (${result.status})${stderr ? `\n${stderr}` : ''}`);
  }
  return result.stdout;
}

export function lstat(path) {
  return lstatSync(path, { throwIfNoEntry: false });
}
// Unlinking needs write access to the parent. Never chmod regular files
// (which may be hard links to a cache) or follow links out of the tree.
export function writableDirectories(path) {
  const stat = lstat(path);
  if (!stat?.isDirectory() || stat.uid !== process.getuid()) return;
  if ((stat.mode & 0o700) !== 0o700) chmodSync(path, (stat.mode & 0o7777) | 0o700);
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    if (entry.isDirectory()) writableDirectories(join(path, entry.name));
  }
}

export function removeOwnedTree(path) {
  const options = { recursive: true, force: true };
  try { rmSync(path, options); }
  catch (error) {
    if (!['EACCES', 'EPERM', 'ENOTEMPTY'].includes(error.code)) throw error;
    writableDirectories(path);
    rmSync(path, options);
  }
}

// Check every existing component, not just the final path. The caller must
// own the state area and serialize changes to it; this is not an OS sandbox.
export function directory(path, { create = false, missing = false } = {}) {
  const full = resolve(path);
  if (dirname(full) === full) return true;
  if (!directory(dirname(full), { create, missing })) return false;
  if (create) mkdirSync(full, { recursive: true, mode: 0o700 });
  const stat = lstat(full);
  if (!stat && missing) return false;
  requireThat(stat?.isDirectory(), 'Expected a real directory (no symlinks)');
  return true;
}

// flock locks the open file description shared with its parent via fd 3.
// Keep the parent descriptor open until the entire critical section is done.
export function locked(path, action, onDirectory = false) {
  const flags = onDirectory ? constants.O_RDONLY | constants.O_DIRECTORY : constants.O_RDWR | constants.O_CREAT;
  const fd = openSync(path, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  let pending = false;
  try {
    if (!onDirectory) {
      const stat = fstatSync(fd);
      requireThat(stat.isFile() && stat.nlink === 1, 'Expected a single-link regular lock file');
    }
    checked('flock', ['-x', '3'], EXIT.unavailable, { stdio: ['ignore', 'ignore', 'inherit', fd] });
    const result = action(fd);
    if (result instanceof Promise) {
      pending = true;
      return result.finally(() => closeSync(fd));
    }
    return result;
  } finally { if (!pending) closeSync(fd); }
}

export function atomicWrite(path, data) {
  const staging = mkdtempSync(join(dirname(path), '.workflow-kit-'));
  try {
    const temp = join(staging, 'content');
    writeFileSync(temp, data, { mode: 0o600 });
    renameSync(temp, path);
  } finally { rmSync(staging, { recursive: true, force: true }); }
}

const checkScope = 'WORKFLOW_KIT_DAGU_CHECK';
// Local CLI only. Steps also get a non-routable API address, never the
// default localhost API (which might be the primary on this machine).
const checkHost = 'dagu-check.invalid';
const checkUrl = `http://${checkHost}:8080`;
const checkConfig = `auth:\n  mode: none\nhost: ${checkHost}\ndefault_execution_mode: local\ncoordinator:\n  enabled: false\ndag_discovery:\n  symlinks: true\nenv_passthrough: [${checkScope}, T3_BIN]\n`;
const targetSetting = /^(?:DAGU_|DAG_RUN_|A4S_DAGU_|WORKFLOW_KIT_DAGU_)/;
const checkShim = root => join(root, 'bin', 'dagu');
const inside = (root, path) => {
  const rel = relative(root, path);
  return rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel);
};
// Resolve even a not-yet-created path through all existing ancestors.
function resolved(path) {
  const full = resolve(path);
  if (lstat(full)) return realpathSync(full);
  return join(resolved(dirname(full)), relative(dirname(full), full));
}
const withoutTarget = env => Object.fromEntries(Object.entries(env).filter(([key]) => !targetSetting.test(key)));
const checkTargetEnv = (root, env) => ({ ...withoutTarget(env), [checkScope]: root,
  DAGU_HOME: root, DAGU_CONFIG: join(root, 'config.yaml'), DAGU_DAGS_DIR: join(root, 'dags'),
  DAGU_URL: checkUrl, A4S_DAGU_URL: checkUrl });
const instanceEnv = (root, env) => ({ ...checkTargetEnv(root, env),
  HOME: join(root, 'home'), XDG_CONFIG_HOME: join(root, 'home/config'), XDG_DATA_HOME: join(root, 'home/data'),
  XDG_CACHE_HOME: join(root, 'home/cache'), XDG_STATE_HOME: join(root, 'home/state'), XDG_RUNTIME_DIR: join(root, 'tmp'),
  TMPDIR: join(root, 'tmp'), TMP: join(root, 'tmp'), TEMP: join(root, 'tmp') });
const baseEnv = (root, env) => {
  const values = instanceEnv(root, env);
  return Object.fromEntries(['PATH', 'HOME', 'TMPDIR', 'TMP', 'TEMP', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME',
    'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_RUNTIME_DIR', 'DAGU_HOME', 'DAGU_CONFIG', 'DAGU_DAGS_DIR',
    'DAGU_URL', 'A4S_DAGU_URL'].map(key => [key, values[key]]).concat([['DAGU_EXECUTABLE', checkShim(root)]]));
};

function checkBinary(env) {
  // A nested scope must not launch its parent's shim as the real executable.
  for (const dir of (env.PATH ?? '').split(delimiter).filter(isAbsolute)) {
    const file = join(dir, 'dagu');
    if (lstat(join(dir, '.workflow-kit-dagu-check'))?.isFile()) continue;
    try { accessSync(file, constants.X_OK); return realpathSync(file); } catch { /* try the next PATH entry */ }
  }
  throw new KitError(EXIT.unavailable, 'Could not find Dagu for an isolated check');
}

// Called only by the shim installed in a launcher-owned directory. No API
// endpoint is used: the CLI is always local with an explicit config and store.
export function isolatedDagu(root, bin, baseSpec, args, env = process.env) {
  const expected = instanceEnv(root, env);
  const refuse = 'Refusing an unverified Dagu check target';
  requireThat(env[checkScope] === root && realpathSync(root) === root &&
    ['DAGU_HOME', 'DAGU_CONFIG', 'DAGU_DAGS_DIR'].every(key => env[key] === expected[key]) &&
    env.A4S_DAGU_URL === checkUrl && env.DAGU_URL === checkUrl &&
    (!env.WORKFLOW_KIT_DAGU_CONTEXT || env.WORKFLOW_KIT_DAGU_CONTEXT === 'local'), refuse, EXIT.unavailable);
  const paths = join(root, 'paths.json');
  const base = join(root, 'base.yaml');
  for (const path of [paths, base, expected.DAGU_CONFIG, expected.DAGU_DAGS_DIR, expected.HOME, expected.TMPDIR,
    expected.XDG_CONFIG_HOME, expected.XDG_DATA_HOME, expected.XDG_CACHE_HOME, expected.XDG_STATE_HOME]) {
    requireThat(resolved(path) === path, refuse, EXIT.unavailable);
  }
  requireThat(readFileSync(expected.DAGU_CONFIG, 'utf8') === checkConfig &&
    readFileSync(base, 'utf8') === baseSpec, refuse, EXIT.unavailable);
  const flags = ['--context', 'local', '--config', expected.DAGU_CONFIG, '--dagu-home', root];
  if (!lstat(paths)) {
    // Discover runtime-resolved storage paths (including queue, logs, run
    // history and contexts) from the known fresh configuration, not caller env.
    const report = executable => checked(executable, [...flags, 'config'], EXIT.unavailable,
      { env: expected, stdio: ['ignore', 'pipe', 'pipe'] }).trim().split('\n').map(line => /^([^:]+):\s+(\/.*)$/.exec(line));
    // Some host wrappers load operational credentials or discard the child
    // environment. Use Dagu's reported executable for the actual checks.
    const actual = report(bin).find(row => row?.[1] === 'Executable')?.[2];
    requireThat(actual && isAbsolute(actual) && actual !== checkShim(root), refuse, EXIT.unavailable);
    bin = realpathSync(actual);
    const rows = report(bin);
    requireThat(rows.every(Boolean) && ['Config file', 'DAGs directory', 'DAG runs', 'Data directory', 'Log directory', 'Queue']
      .every(label => rows.some(([, name]) => name === label)), refuse, EXIT.unavailable);
    const storage = rows.filter(([, name]) => name !== 'Executable').map(([, , path]) => path);
    requireThat(storage.includes(expected.DAGU_DAGS_DIR) && storage.includes(expected.DAGU_CONFIG) &&
      storage.every(path => inside(root, resolved(path))), refuse, EXIT.unavailable);
    writeFileSync(paths, JSON.stringify({ bin, storage }), { flag: 'wx', mode: 0o600 });
  }
  const attested = JSON.parse(readFileSync(paths, 'utf8'));
  requireThat(attested.storage.every(path => inside(root, resolved(path))) && realpathSync(attested.bin) === attested.bin,
    refuse, EXIT.unavailable);

  if (args[0] === 'verify-check') {
    // Bind an executing probe to this actual Dagu run, not just a scope marker
    // that could have been inherited by a run on a different instance.
    requireThat(args.length === 2 && isAbsolute(args[1]) && inside(join(root, 'logs'), realpathSync(args[1])), refuse, EXIT.unavailable);
    return EXIT.pass;
  }
  if (args[0] === '--context' && args[1] === 'local') args = args.slice(2);
  const end = args.indexOf('--');
  const cli = args.slice(0, end === -1 ? undefined : end);
  requireThat(['validate', 'dry', 'test', 'start', 'enqueue', 'status', 'history', 'ls', 'config', 'version'].includes(cli[0]) &&
    !cli.some(arg => /^--(?:context|config|dagu-home|cpu-profile|worker-label)(?:=|$)|^-[^-]*c/.test(arg)), refuse, EXIT.unavailable);
  return run(attested.bin, [...flags, ...args], { env: expected, stdio: 'inherit' }).status;
}

export function withTemporaryDaguHome(action, env = process.env, { preserveToolEnv = false } = {}) {
  const bin = checkBinary(env);
  // Do not allocate under a caller-selected TMPDIR (which could be the primary
  // store or an alias of it).
  const temp = realpathSync('/tmp');
  const inherited = [env.DAGU_HOME, env.DAGU_DAGS_DIR, env.DAGU_DATA_DIR, env.DAGU_LOG_DIR,
    env.DAGU_QUEUE_DIR, env.DAGU_DAG_RUNS_DIR, env.DAGU_CONFIG && dirname(env.DAGU_CONFIG)].filter(isAbsoluteValue);
  requireThat(inherited.every(path => !inside(resolved(path), temp)), 'No independent temporary Dagu location', EXIT.unavailable);
  const home = mkdtempSync(join(temp, 'workflow-kit-dagu-'));
  const cleanup = () => removeOwnedTree(home);
  let pending = false;
  try {
    for (const dir of ['bin', 'home', 'tmp', 'dags']) mkdirSync(join(home, dir), { mode: 0o700 });
    writeFileSync(join(home, 'config.yaml'), checkConfig, { mode: 0o600 });
    writeFileSync(join(home, 'bin/.workflow-kit-dagu-check'), '');
    const shimEnv = checkTargetEnv(home, { ...env, PATH: `${join(home, 'bin')}${delimiter}${env.PATH ?? ''}` });
    const checkEnv = instanceEnv(home, shimEnv);
    const base = JSON.stringify({ shell: 'bash', env: baseEnv(home, checkEnv) });
    writeFileSync(join(home, 'base.yaml'), base, { mode: 0o600 });
    const scope = [home, bin, base].map(value => JSON.stringify(value)).join(', ');
    writeFileSync(checkShim(home), `#!${process.execPath}\nimport(${JSON.stringify(import.meta.url)}).then(({main,isolatedDagu}) => main(() => isolatedDagu(${scope}, process.argv.slice(2))));\n`, { mode: 0o700 });
    // Verify before invoking even a non-Dagu hook. Its Dagu calls use the same
    // checked launcher, which rechecks the path bindings before each command.
    const { status } = run(checkShim(home), ['config'], { env: checkEnv });
    requireThat(status === EXIT.pass && lstat(join(home, 'paths.json'))?.isFile(),
      'Could not verify the isolated Dagu instance', EXIT.unavailable);
    // Mixed code gates keep their tool configuration, caches and scratch.
    // The shim still supplies the isolated environment to Dagu itself.
    const result = action(preserveToolEnv ? shimEnv : checkEnv);
    if (result instanceof Promise) {
      pending = true;
      return result.finally(cleanup);
    }
    return result;
  } finally { if (!pending) cleanup(); }
}

const isAbsoluteValue = path => typeof path === 'string' && isAbsolute(path);

export function daguCheck(args) {
  const [program, ...rest] = args[0] === '--' ? args.slice(1) : ['dagu', ...args];
  requireThat(program, 'dagu-check <Dagu command> | dagu-check -- <offline command>');
  requireThat(process.platform === 'linux', 'dagu-check requires Linux for process cleanup', EXIT.unavailable);
  const owner = fileURLToPath(new URL('./dagu-check-owner.py', import.meta.url));
  return withTemporaryDaguHome(env => run('python3', ['-I', owner, program, ...rest], { env, stdio: 'inherit' }).status);
}

export const positive = /^[1-9][0-9]*$/;
export const identifier = /^[A-Za-z0-9_-]+$/;
export const pin = /^(?:a4s|lane)@([0-9a-f]{40})$/;
export const repoSlug = /^[\w.-]+\/[\w.-]+$/;
export const text = value => typeof value === 'string' && value.trim().length > 0;
export const finalLine = value => value.split(/\r?\n/).findLast(line => line.trim()) ?? '';
