import { cpSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { checked, directory, EXIT, lstat, options, requireThat, text } from './runtime.mjs';

function verifySnapshot(root, dir = root) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) verifySnapshot(root, path);
    else if (entry.isSymbolicLink()) {
      requireThat(realpathSync(path).startsWith(`${root}${sep}`), `Lane snapshot link escapes .dagu: ${relative(root, path)}`);
    } else requireThat(entry.isFile(), `Unsupported lane snapshot entry: ${relative(root, path)}`);
  }
}

export function freeze(args) {
  const { values } = options(args, { repo: { type: 'string' }, output: { type: 'string' },
    'include-source-kit': { type: 'boolean' }, 'source-kit': { type: 'string' }, 'self-contained': { type: 'boolean' } });
  const repo = values.repo ?? process.env.REPO_ROOT;
  const output = values.output ?? process.env.DAGU_DIR;
  requireThat(text(repo) && text(output), 'freeze [--repo DIR (or REPO_ROOT)] [--output DIR (or DAGU_DIR)]');
  const source = resolve(repo, '.dagu');
  const dest = resolve(output);
  const rel = relative(source, dest);
  requireThat(rel && (rel === '..' || rel.startsWith(`..${sep}`) || /^(?:state|worktrees)\//.test(rel)),
    'Snapshot destination must be outside the archived tree');
  directory(source);
  directory(dirname(dest));
  const existing = lstat(dest);
  if (existing) {
    requireThat(existing.isDirectory(), 'Snapshot destination must be a real directory');
    return;
  }
  const stage = mkdtempSync(join(dirname(dest), '.workflow-kit-freeze-'));
  try {
    const archive = join(stage, 'snapshot.tar');
    const snapshot = join(stage, 'dagu');
    mkdirSync(snapshot, { mode: 0o700 });
    const env = { ...process.env, TAR_OPTIONS: '' };
    checked('tar', ['-C', source, '--anchored', '--exclude=./state', '--exclude=./worktrees', '-cf', archive, '.'], EXIT.unavailable, { env });
    checked('tar', ['-C', snapshot, '-xf', archive], EXIT.unavailable, { env });
    // A4S can use its own trusted source before that code has a published pin.
    const sourceKit = values['source-kit'] ?? (values['include-source-kit'] ? resolve(repo, 'packages/workflow-kit') : undefined);
    if (sourceKit) {
      const destKit = join(snapshot, 'workflow-kit-source');
      mkdirSync(destKit);
      for (const entry of ['cli.mjs', 'lib', 'bin']) {
        cpSync(resolve(sourceKit, entry), join(destKit, entry), { recursive: true });
      }
    }
    if (values['self-contained']) verifySnapshot(realpathSync(snapshot));
    try { renameSync(snapshot, dest); }
    catch (error) { if (error.code !== 'ENOTEMPTY' || !lstat(dest)?.isDirectory()) throw error; }
  } finally { rmSync(stage, { recursive: true, force: true }); }
}
