import { createHash } from 'node:crypto';
import { checked, checkedBytes, EXIT, requireThat, text } from './runtime.mjs';

export const prefix = 'packages/workflow-kit/';
const payloadPaths = ['bin', 'cli.mjs', 'lib'].map(path => `${prefix}${path}`);
export const isPayloadPath = path => typeof path === 'string' &&
  payloadPaths.some(root => path === root || (root !== `${prefix}cli.mjs` && path.startsWith(`${root}/`)));
export const vendorPath = '.dagu/vendor/workflow-kit';
// `git -C` does not override inherited repository bindings (e.g. from a hook).
export const gitEnv = { ...process.env };
for (const name of ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_IMPLICIT_WORK_TREE',
  'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_SHALLOW_FILE']) {
  delete gitEnv[name];
}
const gitArgs = (root, args) => ['--no-replace-objects', '-C', root, ...args];
export const git = (root, args) => checked('git', gitArgs(root, args), EXIT.usage, { env: gitEnv });
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

/** Read the exact payload used by sync, in canonical path order. */
export function payload(root, sha) {
  const files = committedFiles(root, sha, payloadPaths).map(file => {
    requireThat(file.path.startsWith(prefix), 'Invalid distribution path');
    const path = file.path.slice(prefix.length);
    requireThat(/^(?:cli\.mjs|(?:bin|lib)\/[\w.-]+(?:\/[\w.-]+)*)$/.test(path) &&
      path.split('/').every(part => part !== '.' && part !== '..'), 'Invalid distribution path');
    return { ...file, path };
  });
  requireThat(['cli.mjs', 'bin/pi', 'lib/runtime.mjs'].every(path => files.some(file => file.path === path)),
    'Committed workflow-kit distribution is incomplete');
  return files;
}

export function committedFiles(root, sha, paths) {
  const tree = git(root, ['ls-tree', '-rz', sha, '--', ...paths]);
  return tree.split('\0').filter(Boolean).map(entry => {
    const match = /^100(644|755) blob ([a-f0-9]{40})\t(.+)$/.exec(entry);
    requireThat(match, 'Distribution must contain only regular Git blobs');
    const path = match[3];
    const bytes = checkedBytes('git', gitArgs(root, ['cat-file', 'blob', match[2]]), EXIT.unavailable, { env: gitEnv });
    return { path, mode: parseInt(match[1], 8), bytes, blob: match[2] };
  }).sort(byPath);
}

const byPath = (a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0;

const isHex = (value, length) => typeof value === 'string' && value.length === length && /^[0-9a-f]+$/.test(value);

// This identity covers paths, bytes and Git's regular/executable modes.
export const payloadDigest = files => sha256([...files].sort(byPath).map(({ path, mode, bytes }) =>
  `${mode.toString(8)} ${sha256(bytes)}  ${path}\n`).join(''));

export function describeRelease(root, sourceCommit) {
  requireThat(isHex(sourceCommit, 40), 'Release sourceCommit must be a full lowercase Git commit ID');
  requireThat(git(root, ['rev-parse', '--verify', `${sourceCommit}^{commit}`]).trim() === sourceCommit,
    'Release sourceCommit must identify a commit');
  const files = payload(root, sourceCommit);
  const digest = payloadDigest(files);
  const pkg = JSON.parse(git(root, ['show', `${sourceCommit}:${prefix}package.json`]));
  requireThat(pkg.name === '@a4s/workflow-kit' && text(pkg.engines?.node), 'Invalid workflow-kit package metadata');
  return { sha256: digest, compatibility: { os: 'linux', node: pkg.engines.node }, files };
}

export function verifyRelease(root, record) {
  requireThat(record?.schemaVersion === 1 && record.channel === 'stable' &&
    isHex(record.distributionSha256, 64) && text(record.releaseNotes), 'Invalid workflow-kit stable release record');
  const { sha256, compatibility, files } = describeRelease(root, record.sourceCommit);
  requireThat(record.distributionSha256 === sha256, 'Release distribution digest does not match the committed payload');
  requireThat(record.compatibility?.os === compatibility.os && record.compatibility?.node === compatibility.node,
    'Release compatibility does not match the committed package');
  return files;
}

/** @param {{path: string, mode: number, bytes: Buffer}[]} [payloadFiles] */
export function distribution(root, sha, payloadFiles = payload(root, sha)) {
  const files = [...payloadFiles];
  files.push({ path: 'VERSION', bytes: Buffer.from(`a4s@${sha}\n`), mode: 0o644 });
  files.sort(byPath);
  const manifest = files.map(({ path, bytes }) => `${sha256(bytes)}  ${vendorPath}/${path}\n`).join('');
  files.push({ path: 'SHA256SUMS', bytes: Buffer.from(manifest), mode: 0o644 });
  return files;
}
