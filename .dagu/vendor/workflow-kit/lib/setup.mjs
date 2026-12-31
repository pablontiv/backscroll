import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync,
  rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { git, vendorPath } from './distribution.mjs';
import { remoteDagu } from './dagu.mjs';
import { loadLane } from './lane.mjs';
import { dagsDirectory, discoverLanes, laneLinkDirectory, laneSelector } from './lane-registry.mjs';
import { directory, EXIT, locked, lstat, options, repoSlug, requireThat, text } from './runtime.mjs';
import { renderTemplate, templates } from './template.mjs';
import { declarationsAt, landedScheduledChanges, registerScheduled, scheduledAuthority,
  scheduledBlob, scheduledDeclarations, verifyScheduledAuthority } from './scheduled.mjs';
import { experimentChild, operational, warnUndeclared } from './operational-dags.mjs';
import { runVendor } from './vendor.mjs';

const executable = new Set(['gate.sh', 'next-issue.sh', 'queue-conformance-lifecycle.sh']);
const ignored = ['.dagu/state/', '.dagu/worktrees/'];
const tryGit = (root, args) => { try { return git(root, args).trim(); } catch { return ''; } };

// Publish only complete files. The next run discards an orphaned staging
// file under the same lock before inspecting the lane.
function publish(stage, path, content, mode) {
  for (const parent of new Set([dirname(stage), dirname(path)])) {
    if (!directory(parent, { missing: true })) mkdirSync(parent, { recursive: true });
  }
  writeFileSync(stage, content);
  chmodSync(stage, mode);
  renameSync(stage, path);
}

function identity(target, values, useAuthorityRoot = false) {
  const file = join(target, '.dagu/lane.env');
  let found;
  if (lstat(file)) {
    const c = loadLane(file, useAuthorityRoot ? { REPO_ROOT: target } : {});
    found = { name: c.name, repo: c.repo, root: c.root, base: c.base, env: c.env };
  } else {
    const origin = tryGit(target, ['remote', 'get-url', 'origin']);
    const github = /^(?:git@github\.com:|(?:https?|git|ssh):\/\/(?:git@)?github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/;
    const repo = values.repo ?? github.exec(origin)?.[1];
    requireThat(repo && repoSlug.test(repo), 'Could not read a GitHub origin; pass --repo OWNER/REPO');
    // The first worktree is the stable checkout, even when run from a linked one.
    const main = git(target, ['worktree', 'list', '--porcelain', '-z']).split('\0')[0];
    requireThat(main.startsWith('worktree '), 'Could not find the primary worktree');
    found = { repo, name: repo.split('/')[1], root: resolve(values.root ?? main.slice('worktree '.length)),
      base: values.base ?? (tryGit(target, ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD']).replace(/^refs\/remotes\/origin\//, '') || 'main') };
  }
  for (const key of ['repo', 'root', 'base']) {
    requireThat(!values[key] || values[key] === found[key], `--${key} conflicts with .dagu/lane.env (${found[key]})`);
  }
  // Keep the existing checkout naming convention for legacy DAG registration.
  requireThat(basename(found.root) === found.name, `Stable checkout directory must be named ${found.name}: ${found.root}`);
  requireThat(/^[a-z0-9][a-z0-9-]*$/.test(found.name) && /^\/[\w./-]+$/.test(found.root) && /^[\w./-]+$/.test(found.base),
    'Unsupported characters in the lane name, root, or base');
  git(target, ['check-ref-format', `refs/heads/${found.base}`]);
  return found;
}

function scaffold(target, lane, check, stage, write) {
  const primary = `${lane.name}.yaml`;
  // A merged lane configuration owns its layout, even if it never had a DAG.
  // The primary is written last when scaffolding a new checkout.
  if (lstat(join(target, '.dagu', primary)) || lstat(join(target, '.dagu', `${lane.name}.yml`)) ||
      tryGit(target, ['ls-tree', 'HEAD', '--', '.dagu/lane.env']) ||
      tryGit(target, ['log', '-1', '--format=%H', '--', `.dagu/${primary}`])) return [];
  requireThat(text(check), 'A new lane needs --check "COMMAND", the deterministic checks for its code');
  const files = readdirSync(templates, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
    .map(entry => relative(templates, join(entry.parentPath, entry.name)))
    .map(source => ({ source, path: source.replace(/^lane(?=[.-].*yaml$)/, lane.name) }))
    .sort((a, b) => Number(a.path === primary) - Number(b.path === primary) || (a.path < b.path ? -1 : 1))
    .filter(({ path }) => !lstat(join(target, '.dagu', path)));
  for (const { source, path } of write ? files : []) {
    const body = renderTemplate(source, lane, check);
    publish(stage, join(target, '.dagu', path), body, executable.has(path) ? 0o755 : 0o644);
  }
  return files.map(({ path }) => `.dagu/${path}`);
}

function ignore(target, stage, write) {
  const path = join(target, '.gitignore');
  const stat = lstat(path);
  requireThat(!stat || stat.isFile(), 'Expected a regular .gitignore');
  const current = stat ? readFileSync(path, 'utf8') : '';
  const lines = new Set(current.split(/\r?\n/).map(line => line.trim().replace(/^\//, '')));
  const missing = ignored.filter(line => !lines.has(line) && !lines.has(line.slice(0, -1)));
  if (write && missing.length) {
    publish(stage, path, `${current}${current && !current.endsWith('\n') ? '\n' : ''}${missing.join('\n')}\n`,
      stat ? stat.mode & 0o777 : 0o644);
  }
  return missing;
}

function install(target, lane, source, write) {
  const stage = join(target, '.dagu/.workflow-kit-transaction');
  requireThat(!lstat(join(stage, 'ready-update')), 'Interrupted kit update; resume it with vendor update', EXIT.unavailable);
  // Keep an installed pin. Upgrades go through vendor update and the lane's PR.
  if (lstat(join(target, vendorPath)) && !lstat(stage)) return 'kept';
  if (!write || !lstat(join(target, '.dagu/lane.env'))) return 'missing';
  const state = mkdtempSync(join(tmpdir(), 'workflow-kit-setup-'));
  try {
    return runVendor(['install', '--target', target, '--state', state, '--lane-repo', lane.repo,
      ...(source ? ['--source', source] : [])]).status;
  } finally { rmSync(state, { recursive: true, force: true }); }
}

const dagNames = lane => [`${lane.name}.yaml`, `${lane.name}-experiment.yaml`];

function primaryPending(target, lane) {
  const primary = git(target, ['worktree', 'list', '--porcelain', '-z']).split('\0')[0];
  if (target !== lane.root || primary !== `worktree ${target}`) return `run from the primary checkout ${lane.root}`;
  const remoteDefault = tryGit(target, ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD']);
  if (remoteDefault && remoteDefault !== `refs/remotes/origin/${lane.base}`) return 'Lane base is not the origin default branch';
  if (tryGit(target, ['branch', '--show-current']) !== lane.base) return `check out ${lane.base} in the primary checkout`;
  if (git(target, ['--no-optional-locks', 'status', '--porcelain', '--untracked-files=all']).trim()) return 'Primary checkout must be clean';
  return '';
}

/** Why this checkout must not be registered yet, or '' when it may be. */
function pending(target, lane) {
  if (target !== lane.root) return `run again from the stable checkout ${lane.root} after merging`;
  if (tryGit(target, ['branch', '--show-current']) !== lane.base) return `check out ${lane.base} in the stable checkout`;
  if (git(target, ['--no-optional-locks', 'status', '--porcelain', '--untracked-files=all', '--', '.dagu', '.gitignore']).trim()) {
    return 'commit and merge the lane files first';
  }
  // Compare with the fetched base so a local-only commit is not registered.
  const base = `refs/remotes/origin/${lane.base}`;
  const selector = relative(target, laneSelector({ dir: join(target, '.dagu'), env: lane.env ?? {} }));
  requireThat(selector && selector !== '..' && !selector.startsWith('../'), 'LANE_SELECTOR must be within the stable checkout');
  const required = ['.dagu/lane.env', selector, ...[...declarationsAt(target, 'HEAD').keys()].map(name => `.dagu/${name}`)];
  for (const path of required) {
    if (!lstat(join(target, path))?.isFile() || !/^100(?:644|755) blob /.test(tryGit(target, ['ls-tree', base, '--', path]))) {
      return `merge ${path} into origin/${lane.base} first`;
    }
  }
  if (git(target, ['diff', '--name-only', base, 'HEAD', '--', '.dagu']).trim()) {
    return `lane files must match origin/${lane.base}`;
  }
  return '';
}

async function register(target, lane, dagsDir, write, laneOnly = false, scheduled = undefined) {
  const source = join(target, '.dagu');
  const laneLink = `.lanes/${lane.name}`;
  const owner = declarationsAt(target, 'HEAD');
  const wanted = laneOnly || scheduled ? [] : [...owner].flatMap(([file, mode]) =>
    mode === 'operational' && !experimentChild(join(source, file)) ? [file] : []);
  const declared = scheduled?.declarations ?? scheduledDeclarations(owner);
  const authority = declared.size ? scheduled?.authority ?? scheduledAuthority(dagsDir) : undefined;
  requireThat(!remoteDagu(), 'Lane registration on a worker must be requested from the authority', EXIT.unavailable);
  if (declared.size) {
    const reason = primaryPending(target, lane);
    requireThat(!reason && tryGit(target, ['rev-parse', 'HEAD']) === git(target, ['rev-parse', `refs/remotes/origin/${lane.base}`]).trim(),
      reason || 'Primary checkout does not match the fetched default branch', EXIT.reject);
    requireThat([...declared.keys()].every(file => !dagNames(lane).includes(file.replace(/\.yml$/, '.yaml'))),
      'Scheduled declarations must be additional root DAGs, not bootstrap DAGs', EXIT.reject);
  }
  if (!lstat(dagsDir)) {
    if (!write) return { linked: [laneLink, ...wanted], removed: [] };
    mkdirSync(dagsDir, { recursive: true });
  }
  // Relative links are interpreted from the actual registry directory.
  const dags = realpathSync(dagsDir);
  const action = async () => {
    const path = join(dags, laneLink);
    const linkStat = lstat(path);
    requireThat(!linkStat || (linkStat.isSymbolicLink() && realpathSync(path) === source),
      `Refusing to replace lane registration ${path}`, EXIT.reject);
    const links = new Map(readdirSync(dags).filter(name => /\.ya?ml$/.test(name)).map(name => {
      const path = join(dags, name);
      return [name, lstat(path)?.isSymbolicLink() ? resolve(dags, readlinkSync(path)) : ''];
    }));
    // Check every destination before changing any link. A legacy live or
    // stale link is not authorization to remove, replace, or stop that DAG.
    for (const [name, link] of links) {
      if (link && dirname(link) === source && (experimentChild(link) || !operational(owner.get(basename(link))))) warnUndeclared(name);
    }
    for (const name of wanted) {
      const link = links.get(name);
      const alternate = name.replace(/\.ya?ml$/, name.endsWith('.yaml') ? '.yml' : '.yaml');
      requireThat(!links.has(alternate) && (link === undefined || link === join(source, name)),
        `Conflicting DAG registration for ${name}`, EXIT.reject);
    }
    const linked = wanted.filter(name => !links.has(name));
    const additional = authority ? await registerScheduled(target, dags, declared, write, authority, scheduled?.beforeLink) : undefined;
    if (write) {
      for (const name of linked) {
        symlinkSync(join(source, name), join(dags, name));
      }
      if (!linkStat) {
        mkdirSync(laneLinkDirectory(dags), { recursive: true });
        symlinkSync(source, path, 'dir');
      }
    }
    return { linked: [...(linkStat ? [] : [laneLink]), ...linked, ...(additional?.linked ?? [])], removed: [],
      ...(additional && { observations: additional.observations }) };
  };
  return write ? locked(dags, action, true) : action();
}

// Reconciliation is off the delivery lane. It may fast-forward the clean
// primary checkout, never reset it, and never run setup from the run worktree.
export async function registerLandedScheduled(record, dags, prepare, beforeLink) {
  const authority = scheduledAuthority(dags, record.authority);
  const remote = record.remoteLanding || record.workerRequest;
  // A clone-only authority registers the lane's clone, not the REPO_ROOT
  // used for runs on the worker. Resolve it from the existing registry.
  const registered = remote && discoverLanes(dags).find(lane => lane.name === record.lane &&
    lane.env.GH_REPO?.toLowerCase() === record.repo.toLowerCase());
  requireThat(!remote || registered, 'Scheduled landing lane is not registered at the authority', EXIT.reject);
  const root = remote ? registered.root : record.root;
  const target = realpathSync(root);
  requireThat(target === root, 'Scheduled landing does not name the stable checkout');
  return locked(target, async () => {
    const lane = identity(target, { repo: record.repo, root: target, base: record.base }, remote);
    const reason = primaryPending(target, lane);
    requireThat(!reason && lane.name === record.lane, reason || 'Scheduled landing has the wrong lane owner', EXIT.reject);
    await verifyScheduledAuthority(authority, dags);
    const base = `refs/remotes/origin/${lane.base}`;
    if (!record.initialized || Object.values(record.files ?? {}).some(item => !item.registered || item.pending)) {
      git(target, ['fetch', '--no-tags', 'origin', `refs/heads/${lane.base}:${base}`]);
    }
    git(target, ['merge-base', '--is-ancestor', record.commit, base]);
    const changes = landedScheduledChanges(target, record);
    const current = declarationsAt(target, base);
    // A fast-forward must not bring an already linked pending DAG into play.
    for (const [file, approval] of current) {
      if (approval !== 'pending-host-approval') continue;
      for (const name of [file, file.replace(/\.ya?ml$/, file.endsWith('.yaml') ? '.yml' : '.yaml')]) {
        const path = join(dags, name);
        requireThat(!lstat(path)?.isSymbolicLink() || resolve(dags, readlinkSync(path)) !== join(target, '.dagu', file),
          `${file} is linked but declared pending host approval`, EXIT.reject);
      }
    }
    const selected = prepare(changes, current, authority.identity, target);
    if (!selected.size) return { observations: {} };
    for (const { file, blob } of changes.filter(item => selected.has(item.file))) {
      requireThat(scheduledBlob(target, file, base) === blob, `Landed source for ${file} has changed; cannot verify this delivery`, EXIT.reject);
    }
    if (tryGit(target, ['rev-parse', 'HEAD']) !== tryGit(target, ['rev-parse', base])) {
      git(target, ['merge', '--ff-only', base]);
    }
    const notLanded = pending(target, lane);
    requireThat(!notLanded, notLanded, EXIT.reject);
    return register(target, lane, dags, true, true, { declarations: selected, authority, beforeLink });
  }, true);
}

export async function setup(args) {
  const { values } = options(args, { target: { type: 'string' }, repo: { type: 'string' }, root: { type: 'string' },
    base: { type: 'string' }, check: { type: 'string' }, source: { type: 'string' }, 'dags-dir': { type: 'string' },
    'dry-run': { type: 'boolean' }, 'register-only': { type: 'boolean' } });
  if (values.root) values.root = resolve(values.root);
  const target = realpathSync(resolve(values.target ?? process.cwd()));
  requireThat(git(target, ['rev-parse', '--show-toplevel']).trim() === target, 'Target must be the repository root');
  const write = !values['dry-run'];
  const result = await locked(target, async () => {
    const dagu = join(target, '.dagu');
    directory(dagu, { missing: true });
    const lane = identity(target, values);
    const dags = resolve(values['dags-dir'] ?? dagsDirectory());
    if (values['register-only']) {
      const reason = pending(target, lane);
      const registration = reason ? { linked: [], removed: [], pending: reason } : await register(target, lane, dags, write, true);
      return { lane: lane.name, status: reason ? 'pending' : 'registered', changed: Boolean(registration.linked.length), ...registration };
    }
    const stage = join(dagu, '.workflow-kit-setup');
    if (write && lstat(stage)) rmSync(stage);
    const created = scaffold(target, lane, values.check, stage, write);
    const gitignore = ignore(target, stage, write);
    const kit = install(target, lane, values.source, write);
    const kitChange = kit === 'installed' || kit === 'current' || (!write && kit === 'missing' &&
      (created.includes('.dagu/lane.env') || lstat(join(dagu, 'lane.env'))));
    const reason = created.length || gitignore.length || kitChange ? 'commit and merge the lane files first' :
      kit === 'missing' ? 'the lane needs .dagu/lane.env and an installed kit' : pending(target, lane);
    const registration = reason ? { linked: [], removed: [], pending: reason } :
      await register(target, lane, dags, write);
    const changed = Boolean(created.length || gitignore.length || registration.linked.length || registration.removed.length || kitChange);
    return { lane: lane.name, status: reason ? 'pending' : 'registered', changed, created, gitignore, kit, ...registration };
  }, true);
  console.log(JSON.stringify(result, null, 2));
}
