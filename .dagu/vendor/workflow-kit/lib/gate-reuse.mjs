import { createHash } from 'node:crypto';
import { closeSync, openSync, readdirSync, readSync, realpathSync, statSync } from 'node:fs';
import { delimiter, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXIT, identifier, lstat, requireThat, run, text } from './runtime.mjs';
import { json, oid, readBytes } from './lane.mjs';
import { git, gitRun, hookEnvironment } from './delivery.mjs';

export const reusePolicy = 'gate-reuse.json';
const valid = (condition, message) => requireThat(condition, message, EXIT.unavailable);
const digest = value => createHash('sha256').update(typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value)).digest('hex');
const only = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(key => keys.includes(key));
const covers = (entry, path) => entry.endsWith('/') ? path.startsWith(entry) : path === entry;

function loadPolicy(c) {
  const policy = json(readBytes(join(c.config.lanePath, reusePolicy)).toString('utf8'));
  valid(only(policy, ['version', 'checks']) && policy.version === 1 && Array.isArray(policy.checks) && policy.checks.length,
    'policy must have version 1 and a nonempty checks list');
  for (const check of policy.checks) {
    valid(only(check, ['name', 'kind', 'unrelated', 'tools', 'env']) && text(check.name) && identifier.test(check.name)
      && ['local', 'device'].includes(check.kind), 'policy checks need a valid name and kind (local or device)');
    if (check.kind === 'device') continue;
    // Literal files or directories only. Lane code is always an input.
    valid(Array.isArray(check.unrelated) && check.unrelated.length && check.unrelated.every(path => text(path)
      && !/[\0\\*?[\]]/.test(path) && path.replace(/\/$/, '').split('/').every(part => part && part !== '.' && part !== '..')
      && path.split('/')[0] !== '.dagu'), `${check.name} has an invalid unrelated path`);
    valid(Array.isArray(check.tools) && check.tools.length && check.tools.every(argv => Array.isArray(argv) && argv.length && argv.every(text)),
      `${check.name} needs tool identity commands`);
    valid(check.env === undefined || (Array.isArray(check.env) && check.env.every(text)), `${check.name} has an invalid env list`);
  }
  valid(new Set(policy.checks.map(check => check.name)).size === policy.checks.length, 'policy check names must be unique');
  return policy.checks;
}

// Match freeze: run state is not lane code. Links could hide external inputs.
function frozenDigest(root) {
  const hash = createHash('sha256');
  const walk = (dir, prefix) => {
    for (const name of readdirSync(dir).sort()) {
      if (!prefix && ['state', 'worktrees'].includes(name)) continue;
      const path = join(dir, name);
      const entry = `${prefix}${name}`;
      const stat = lstat(path);
      if (stat?.isDirectory()) walk(path, `${entry}/`);
      else {
        valid(stat?.isFile(), `frozen lane entry is not a regular file: ${entry}`);
        hash.update(`${JSON.stringify(entry)} ${stat.mode} ${digest(readBytes(path, 64 * 1024 * 1024))}\n`);
      }
    }
  };
  walk(root, '');
  return hash.digest('hex');
}

// Stream: tool executables can be larger than the bounded evidence reader allows.
function contentDigest(path) {
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  const fd = openSync(path, 'r');
  try {
    for (let size; (size = readSync(fd, buffer, 0, buffer.length, null));) hash.update(buffer.subarray(0, size));
  } finally { closeSync(fd); }
  return hash.digest('hex');
}

function toolIdentity(c, argv, env) {
  const [program, ...args] = argv;
  const candidates = program.includes('/') ? [resolve(c.path, program)]
    : (env.PATH ?? '').split(delimiter).map(dir => resolve(c.path, dir, program));
  const found = candidates.find(path => {
    const stat = statSync(path, { throwIfNoEntry: false });
    return stat?.isFile() && (stat.mode & 0o111);
  });
  valid(found, `tool not found: ${program}`);
  const path = realpathSync(found);
  const result = run(found, args, { cwd: c.path, env, stdio: ['ignore', 'pipe', 'pipe'] });
  valid(result.status === 0, `tool identity command failed: ${argv.join(' ')}`);
  // Metadata and version output can survive an in-place replacement.
  return [path, statSync(path).mode, contentDigest(path), digest(result.stdout), digest(result.stderr)];
}

function identity(c, check, gateEnv) {
  // Use the environment of the check's own hook call, including per-attempt values.
  const env = hookEnvironment(c, c.step, { ...gateEnv, GATE_CHECK: check.name });
  return {
    lane: digest([frozenDigest(c.config.lanePath), frozenDigest(fileURLToPath(new URL('.', import.meta.url)))]),
    configuration: digest([c.config.env, check, (check.env ?? []).map(name => env[name] ?? null)]),
    tools: digest(check.tools.map(argv => toolIdentity(c, argv, env))),
  };
}

const tree = (c, from, to) => git(c.path, ['--no-replace-objects', 'diff-tree', '-r', '-z', '--no-renames', '--ignore-submodules=none', from, to]);

/**
 * Git grep does not search symlink targets or submodules. Return the first one a
 * check could use to reach unrelated paths. The candidate is checked out and clean.
 */
function hiddenDependency(c, a, check) {
  const root = realpathSync(c.path);
  for (const entry of git(c.path, ['--no-replace-objects', 'ls-tree', '-r', '-z', '--full-tree', a.candidate]).split('\0').slice(0, -1)) {
    const mode = entry.slice(0, 6);
    const path = entry.slice(entry.indexOf('\t') + 1);
    if (!['120000', '160000'].includes(mode) || check.unrelated.some(item => covers(item, path))) continue;
    if (mode === '160000') return path;
    const file = join(c.path, path);
    if (!lstat(file)?.isSymbolicLink()) return path;
    let target;
    try { target = relative(root, realpathSync(file)); }
    catch { return path; } // Dangling or cyclic.
    // Outside the checkout, or the whole checkout.
    if (!target || target.split('/')[0] === '..') return path;
    // The target is inside an unrelated path or contains one.
    if (check.unrelated.some(item => covers(item, target) || covers(item, `${target}/`) || item.startsWith(`${target}/`))) return path;
  }
}

/** Explain why the prior success does not apply, or return the proven base move. */
function compare(c, a, check, current, evidence, gateEnv) {
  if (!evidence) return { reason: 'missing prior evidence' };
  valid([evidence.attempt, evidence.base, evidence.candidate].every(text) && identifier.test(evidence.attempt)
    && oid.test(evidence.base) && oid.test(evidence.candidate), 'malformed prior evidence');
  for (const [key, label] of [['lane', 'frozen hooks, policy or kit'], ['configuration', 'configuration'], ['tools', 'tools']]) {
    if (!evidence.identity?.[key] || evidence.identity[key] !== current[key]) return { reason: `${label} changed` };
  }
  if (tree(c, evidence.base, evidence.candidate) !== tree(c, a.base, a.candidate)) return { reason: 'candidate content changed' };
  // Without rename detection, both sides of a rename must be unrelated.
  const fields = tree(c, evidence.candidate, a.candidate).split('\0').slice(0, -1);
  const paths = [];
  for (let i = 0; i < fields.length; i += 2) {
    const path = fields[i + 1];
    const modes = /^:(\d{6}) (\d{6}) /.exec(fields[i]);
    if (!modes?.slice(1).every(mode => ['000000', '100644'].includes(mode))) return { reason: `not a plain file: ${JSON.stringify(path)}` };
    if (!check.unrelated.some(entry => covers(entry, path))) return { reason: `possible input changed: ${JSON.stringify(path)}` };
    paths.push(path);
  }
  if (paths.length) {
    // The path policy alone does not prove independence. A mention of a changed
    // file anywhere else in the tree means that a check could read it.
    const names = [...new Set(paths.map(path => path.split('/').at(-1)))];
    const found = gitRun(c.path, ['--no-replace-objects', 'grep', '-l', '-z', '-F', ...names.flatMap(name => ['-e', name]), a.candidate, '--',
      '.', ...check.unrelated.map(entry => `:(exclude,literal)${entry}`)]);
    valid([0, 1].includes(found.status), 'could not search for references to changed files');
    if (found.status === 0) {
      const file = found.stdout.toString('utf8').split('\0')[0].slice(a.candidate.length + 1);
      return { reason: `uncertain dependency: ${JSON.stringify(file)} mentions a changed file` };
    }
    const hidden = hiddenDependency(c, a, check);
    if (hidden) return { reason: `uncertain dependency: ${JSON.stringify(hidden)} is a link or submodule that could expose a changed file` };
    // A negative text search cannot rule out globs or computed dependencies.
    // Require a positive, revision-bound proof from the frozen lane as well.
    const proof = join(c.config.lanePath, 'hooks', 'gate-independent.sh');
    const expected = `${check.name}:${a.candidate}`;
    const env = hookEnvironment(c, c.step, { ...gateEnv, GATE_CHECK: check.name, PRIOR_CANDIDATE: evidence.candidate });
    const result = lstat(proof)?.isFile() && run('bash', ['--noprofile', '--norc', '-eu', proof],
      { cwd: c.path, env, stdio: ['ignore', 'pipe', 'pipe'] });
    if (result?.status !== 0 || result.stdout.toString('utf8').trim() !== expected) {
      return { reason: 'uncertain dependency: independence not proven by the frozen lane' };
    }
  }
  return { paths };
}

/**
 * Split the code gate under the frozen policy. Any doubt runs the check in full.
 * `prior` is the run-owned state of the attempt that stopped for a base move.
 * `gateEnv` holds the variables the kit adds to each gate hook call.
 */
export function planGateReuse(c, a, id, prior, gateEnv, log, unchanged) {
  const say = message => log(`Gate reuse: ${message}\n`);
  if (c.upgrade) {
    say('full gate; kit upgrades are not eligible.');
    return;
  }
  let checks;
  try { checks = loadPolicy(c); }
  catch (error) {
    say(`full gate; invalid or missing policy: ${error.message}`);
    return;
  }
  const evidence = prior?.phase === 'base_moved' && prior.gatePassed === true && Array.isArray(prior.gateChecks) ? prior.gateChecks : [];
  const snapshot = check => {
    valid(unchanged(), 'candidate checkout changed');
    return identity(c, check, gateEnv);
  };
  const assess = check => {
    if (check.kind === 'device') return { reason: 'device checks are never reused' };
    let current;
    try {
      current = snapshot(check);
      const records = evidence.filter(item => item?.name === check.name);
      valid(records.length <= 1, 'duplicate prior evidence');
      return { ...compare(c, a, check, current, records[0], gateEnv), record: records[0], current };
    } catch (error) { return { reason: `could not prove its inputs (${error.message})`, current }; }
  };
  const ran = new Map();
  let reused = [];
  const stable = ({ check, current }) => {
    if (!current) return false;
    try { if (digest(snapshot(check)) === digest(current)) return true; }
    catch { /* An unreadable identity is not evidence. */ }
    say(`${check.name} left no reusable evidence: its tools or lane changed while it ran, or the checkout changed.`);
    return false;
  };
  return {
    names: checks.map(check => check.name),
    // Bracket each hook individually. After any execution, reassess all
    // tentative skips: even a device check can replace a local check's tool.
    *required() {
      reassess: for (;;) {
        const pending = [];
        for (const check of checks) {
          if (ran.has(check.name)) continue;
          const assessment = assess(check);
          if ('paths' in assessment && assessment.paths) {
            pending.push({ check, record: assessment.record, paths: assessment.paths });
            continue;
          }
          say(`${check.name} runs in full: ${assessment.reason}.`);
          yield check.name;
          const item = { check, current: assessment.current };
          if (!stable(item)) item.current = undefined;
          ran.set(check.name, item);
          continue reassess;
        }
        reused = pending.map(({ record }) => record);
        for (const { check, record, paths } of pending) {
          say(`${check.name} reused from attempt ${record.attempt}. Candidate ${record.candidate} -> ${a.candidate}; ` +
            `base ${record.base} -> ${a.base}; changed paths ${JSON.stringify(paths)}. ` +
            'Reason: the candidate patch, lane, configuration and tools are identical, and every changed path is unrelated and unreferenced.');
        }
        return;
      }
    },
    // Call only after the entire gate passed on an unchanged checkout. A reused
    // result keeps pointing at the attempt that ran it, so moves do not compound.
    evidence: () => [...reused, ...[...ran.values()].filter(stable).map(({ check, current }) =>
      ({ name: check.name, attempt: id, base: a.base, candidate: a.candidate, identity: current }))],
  };
}
