import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync,
  rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { git, vendorPath } from './distribution.mjs';
import { loadLane } from './lane.mjs';
import { directory, EXIT, locked, lstat, options, repoSlug, requireThat, text } from './runtime.mjs';
import { runVendor } from './vendor.mjs';

const templates = fileURLToPath(new URL('./templates/', import.meta.url));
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

function identity(target, values) {
  const file = join(target, '.dagu/lane.env');
  let found;
  if (lstat(file)) {
    const c = loadLane(file);
    found = { name: c.name, repo: c.repo, root: c.root, base: c.base };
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
  // Dispatch finds a primary DAG by this naming rule.
  requireThat(basename(found.root) === found.name, `Stable checkout directory must be named ${found.name}: ${found.root}`);
  requireThat(/^[a-z0-9][a-z0-9-]*$/.test(found.name) && /^\/[\w./-]+$/.test(found.root) && /^[\w./-]+$/.test(found.base),
    'Unsupported characters in the lane name, root, or base');
  git(target, ['check-ref-format', `refs/heads/${found.base}`]);
  return found;
}

function scaffold(target, lane, check, stage, write) {
  const primary = `${lane.name}.yaml`;
  // The primary DAG is written last. Once it exists the lane owns its layout,
  // including any template files it has since changed or deleted.
  if (lstat(join(target, '.dagu', primary)) || tryGit(target, ['log', '-1', '--format=%H', '--', `.dagu/${primary}`])) return [];
  requireThat(text(check), 'A new lane needs --check "COMMAND", the deterministic checks for its code');
  const values = { LANE: lane.name, REPO_ROOT: lane.root, GH_REPO: lane.repo, BASE: lane.base, HOME: homedir(), CHECK: check };
  const files = readdirSync(templates, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
    .map(entry => relative(templates, join(entry.parentPath, entry.name)))
    .map(source => ({ source, path: source.replace(/^lane(?=[.-].*yaml$)/, lane.name) }))
    .sort((a, b) => Number(a.path === primary) - Number(b.path === primary) || (a.path < b.path ? -1 : 1))
    .filter(({ path }) => !lstat(join(target, '.dagu', path)));
  for (const { source, path } of write ? files : []) {
    const body = readFileSync(join(templates, source), 'utf8')
      .replace(/__(LANE|REPO_ROOT|GH_REPO|BASE|HOME|CHECK)__/g, (_, key) => values[key]);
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

/** Why this checkout must not be registered yet, or '' when it may be. */
function pending(target, lane) {
  if (target !== lane.root) return `run again from the stable checkout ${lane.root} after merging`;
  if (tryGit(target, ['branch', '--show-current']) !== lane.base) return `check out ${lane.base} in the stable checkout`;
  if (git(target, ['--no-optional-locks', 'status', '--porcelain', '--untracked-files=all', '--', '.dagu', '.gitignore']).trim()) {
    return 'commit and merge the lane files first';
  }
  // Compare with the fetched base so a local-only commit is not registered.
  const base = `refs/remotes/origin/${lane.base}`;
  const [delivery, experiment] = dagNames(lane).map(name => `.dagu/${name}`);
  const required = [delivery, '.dagu/next-issue.sh', '.dagu/lane.env'];
  if (lstat(join(target, experiment))) required.push(experiment);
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

function register(target, lane, dagsDir, write) {
  const source = join(target, '.dagu');
  const wanted = dagNames(lane).filter(name => lstat(join(source, name))?.isFile());
  if (!lstat(dagsDir)) {
    if (!write) return { linked: wanted, removed: [] };
    mkdirSync(dagsDir, { recursive: true });
  }
  // Relative links are interpreted from the actual registry directory.
  const dags = realpathSync(dagsDir);
  const action = () => {
    const owned = link => dirname(link) === source;
    const links = new Map(readdirSync(dags).filter(name => /\.ya?ml$/.test(name)).map(name => {
      const path = join(dags, name);
      return [name, lstat(path)?.isSymbolicLink() ? resolve(dags, readlinkSync(path)) : ''];
    }));
    // Check every destination before changing any link.
    for (const name of wanted) {
      const link = links.get(name);
      requireThat(link === undefined || (link && owned(link)),
        `Refusing to replace ${join(dags, name)}: ${link ? `it links to ${link}` : 'not a symlink'}`, EXIT.reject);
    }
    const linked = wanted.filter(name => links.get(name) !== join(source, name));
    const removed = [...links].filter(([name, link]) => !wanted.includes(name) && link && owned(link) &&
      !statSync(link, { throwIfNoEntry: false })).map(([name]) => name);
    if (write) {
      for (const name of linked) {
        // Replace atomically so a scheduled Dagu scan never sees a gap.
        const temp = join(dags, `.${name}.workflow-kit`);
        if (lstat(temp)) rmSync(temp);
        symlinkSync(join(source, name), temp);
        renameSync(temp, join(dags, name));
      }
      for (const name of removed) unlinkSync(join(dags, name));
    }
    return { linked, removed };
  };
  return write ? locked(dags, action, true) : action();
}

export function setup(args) {
  const { values } = options(args, { target: { type: 'string' }, repo: { type: 'string' }, root: { type: 'string' },
    base: { type: 'string' }, check: { type: 'string' }, source: { type: 'string' }, 'dags-dir': { type: 'string' },
    'dry-run': { type: 'boolean' } });
  if (values.root) values.root = resolve(values.root);
  const target = realpathSync(resolve(values.target ?? process.cwd()));
  requireThat(git(target, ['rev-parse', '--show-toplevel']).trim() === target, 'Target must be the repository root');
  const write = !values['dry-run'];
  const result = locked(target, () => {
    const dagu = join(target, '.dagu');
    directory(dagu, { missing: true });
    const stage = join(dagu, '.workflow-kit-setup');
    if (write && lstat(stage)) rmSync(stage);
    const lane = identity(target, values);
    const created = scaffold(target, lane, values.check, stage, write);
    const gitignore = ignore(target, stage, write);
    const kit = install(target, lane, values.source, write);
    const kitChange = kit === 'installed' || kit === 'current' || (!write && kit === 'missing' &&
      (created.includes('.dagu/lane.env') || lstat(join(dagu, 'lane.env'))));
    const reason = created.length || gitignore.length || kitChange ? 'commit and merge the lane files first' :
      kit === 'missing' ? 'the lane needs .dagu/lane.env and an installed kit' : pending(target, lane);
    const registration = reason ? { linked: [], removed: [], pending: reason } :
      register(target, lane, resolve(values['dags-dir'] ?? process.env.DAGU_DAGS_DIR ??
        join(process.env.DAGU_HOME ?? join(homedir(), '.dagu'), 'dags')), write);
    const changed = Boolean(created.length || gitignore.length || registration.linked.length || registration.removed.length || kitChange);
    return { lane: lane.name, status: reason ? 'pending' : 'registered', changed, created, gitignore, kit, ...registration };
  }, true);
  console.log(JSON.stringify(result, null, 2));
}
