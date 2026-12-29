import { createHash } from 'node:crypto';
import { closeSync, copyFileSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { oid, readJson, writeJson } from './lane.mjs';
import { checked, checkedBytes, directory, EXIT, lstat, repoSlug, requireThat } from './runtime.mjs';

// The artifact path is stable across Dagu attempts of the same run. Keep the
// corresponding mutable workspace in repository-owned state, not in Dagu storage.
export function rcaWorkPath(dags, artifacts) {
  return join(dags, '.dag-rca', 'workspaces', createHash('sha256').update(artifacts).digest('hex'));
}

export function latestRcaSnapshot(artifacts) {
  if (!artifacts) return;
  const root = join(artifacts, 'rca-evidence');
  if (!directory(root, { missing: true })) return;
  const last = readdirSync(root).filter(name => /^\d{12}$/.test(name)).sort().at(-1);
  if (last) return join(root, last);
}

const evidenceDir = path => join(path, 'files');
export function rcaEvidenceDir(work, artifacts) {
  if (!artifacts || lstat(work)) return work;
  const snapshot = latestRcaSnapshot(artifacts);
  return snapshot ? evidenceDir(snapshot) : work;
}

const git = (cwd, args, opts) => checked('git', args, EXIT.unavailable, { cwd, ...opts })?.trim();
const diff = ['diff', '--binary', '--full-index', '--no-ext-diff', '--no-textconv', '--no-renames', '--src-prefix=a/', '--dst-prefix=b/'];

function writeCommand(path, cwd, args, input) {
  const fd = openSync(path, 'wx', 0o600);
  try { git(cwd, args, { input, stdio: [input ? 'pipe' : 'ignore', fd, 'inherit'] }); }
  finally { closeSync(fd); }
}

const scratchTrees = new Set(['checkout', 'replay', 'gate-dagu', 'candidate', 'rejected', 'probe', 'base']);
const treeMarkers = ['.git', 'node_modules'];

function copyEvidence(from, to, parent = '') {
  for (const name of readdirSync(from)) {
    const source = join(from, name);
    const target = join(to, name);
    const path = join(parent, name);
    const stat = lstatSync(source);
    let excluded;
    if (treeMarkers.includes(name)) excluded = 'repository metadata or dependencies';
    else if (stat.isSymbolicLink()) excluded = 'symbolic link';
    else if (stat.isDirectory()) {
      // The fixed scratch paths and mkdtemp replay/candidate paths are reserved
      // at the workspace root only. Other rebuilt trees identify themselves.
      if (!parent && (scratchTrees.has(name) || /^(candidate|replay)-[a-zA-Z0-9]{6}$/.test(name))) {
        excluded = 'RCA scratch tree';
      } else {
        const marker = treeMarkers.find(marker => lstat(join(source, marker)));
        if (marker) excluded = `tree contains ${marker}`;
      }
      if (!excluded) {
        mkdirSync(target, { mode: 0o700 });
        copyEvidence(source, target, path);
      }
    } else if (stat.isFile()) copyFileSync(source, target);
    else excluded = 'not a regular file or directory';
    if (excluded) console.error(`dag-rca: skipping evidence path ${JSON.stringify(path)} (${excluded})`);
  }
}

function saveCheckout(work, snapshot) {
  const path = join(work, 'checkout');
  if (!lstat(path)) return;
  const fix = readJson(join(work, 'checkout.json'));
  requireThat(fix && repoSlug.test(fix.repo) && oid.test(fix.baseCommit) && fix.path === path,
    'Missing checkout metadata');
  const head = git(path, ['rev-parse', 'HEAD']);
  const branch = git(path, ['branch', '--show-current']);
  const branches = git(path, ['for-each-ref', '--format=%(objectname) %(refname)', 'refs/heads/'])
    .split('\n').filter(Boolean).map(line => line.split(' '));
  const candidate = fix.candidateReplay?.commit;
  // Git patches cannot represent an unmerged index. Keep the workspace rather
  // than publish an incomplete snapshot and destroy the only copy.
  requireThat(!git(path, ['ls-files', '--unmerged']), 'Checkout has unmerged index entries');
  const root = join(snapshot, 'checkout-state');
  directory(root, { create: true });
  // Keep objects outside the pinned public base's closure, including exact
  // candidate replay commits (they are never pushed by RCA).
  writeCommand(join(root, 'commits.pack'), path, ['pack-objects', '--stdout', '--revs'],
    [...new Set([head, candidate, ...branches.map(([commit]) => commit)].filter(Boolean)), `^${fix.baseCommit}`, ''].join('\n'));
  writeCommand(join(root, 'staged.patch'), path, [...diff, '--cached', '--']);
  writeCommand(join(root, 'unstaged.patch'), path, [...diff, '--']);
  const untracked = checkedBytes('git', ['ls-files', '--others', '--exclude-standard', '-z'], EXIT.unavailable, { cwd: path });
  requireThat(!untracked.includes(Buffer.from('/\0')), 'Checkout has an untracked nested repository');
  checked('tar', ['-cf', join(root, 'untracked.tar'), '--no-recursion', '--null', '-T', '-'], EXIT.unavailable,
    { cwd: path, input: untracked, stdio: ['pipe', 'ignore', 'inherit'] });
  writeJson(join(root, 'head.json'), { head, branch, branches });
}

export function finishRcaWorkspace(work, artifacts, verdictFile) {
  if (!lstat(work)) return;
  let staging;
  try {
    const root = join(artifacts, 'rca-evidence');
    directory(root, { create: true });
    const last = latestRcaSnapshot(artifacts);
    const next = String(last ? Number(basename(last)) + 1 : 1).padStart(12, '0');
    staging = mkdtempSync(join(root, '.saving-'));
    const files = evidenceDir(staging);
    directory(files, { create: true });
    copyEvidence(work, files);
    // Capture the current review even if the step failed or was retried alone,
    // in which case the downstream copy did not update the workspace.
    for (const name of ['qa.txt', 'retained-review.txt']) {
      const review = join(artifacts, name);
      if (lstat(review)?.isFile()) copyFileSync(review, join(files, name));
    }
    if (verdictFile && lstat(verdictFile)?.isFile()) copyFileSync(verdictFile, join(files, 'verdict.json'));
    saveCheckout(work, staging);
    renameSync(staging, join(root, next));
    rmSync(work, { recursive: true });
  } catch (error) {
    console.error(`dag-rca: workspace cleanup incomplete; keeping ${work}: ${error.message}`);
  } finally {
    if (staging && lstat(staging)) {
      try { rmSync(staging, { recursive: true }); }
      catch (error) { console.error(`dag-rca: could not remove incomplete evidence: ${error.message}`); }
    }
  }
}

function restoreCheckout(work, snapshot, destination) {
  const root = join(snapshot, 'checkout-state');
  if (!lstat(root)) return;
  const { head, branch, branches } = readJson(join(root, 'head.json'));
  const fix = readJson(join(work, 'checkout.json'));
  const { repo, base, baseCommit, candidateReplay } = fix;
  requireThat(repoSlug.test(repo) && oid.test(baseCommit) && oid.test(head), 'Invalid retained checkout metadata');
  const path = join(work, 'checkout');
  directory(path, { create: true });
  git(path, ['init', '--quiet']);
  git(path, ['remote', 'add', 'origin', `https://github.com/${repo}.git`]);
  git(path, ['fetch', '--no-tags', 'origin', baseCommit]);
  git(path, ['update-ref', `refs/remotes/origin/${base}`, baseCommit]);
  const pack = openSync(join(root, 'commits.pack'), 'r');
  try { git(path, ['unpack-objects'], { stdio: [pack, 'ignore', 'inherit'] }); }
  finally { closeSync(pack); }
  if (candidateReplay?.commit) git(path, ['update-ref', 'refs/rca/rejected-candidate', candidateReplay.commit]);
  for (const [commit, ref] of branches) {
    requireThat(oid.test(commit) && ref.startsWith('refs/heads/'), 'Invalid retained branch');
    git(path, ['update-ref', ref, commit]);
  }
  git(path, ['checkout', '--quiet', '--detach', head]);
  if (branch) git(path, ['symbolic-ref', 'HEAD', `refs/heads/${branch}`]);
  for (const name of ['staged.patch', 'unstaged.patch']) {
    const patch = join(root, name);
    if (lstat(patch).size) git(path, ['apply', '--whitespace=nowarn', ...(name === 'staged.patch' ? ['--index'] : []), '--', patch]);
  }
  checked('tar', ['-xf', join(root, 'untracked.tar')], EXIT.unavailable, { cwd: path });
  writeJson(join(work, 'checkout.json'), { ...fix, path: join(destination, 'checkout') });
}

export function restoreRcaWorkspace(work, snapshot, { checkout = true } = {}) {
  if (lstat(work)) return;
  directory(dirname(work), { create: true });
  const staging = mkdtempSync(join(dirname(work), '.restore-'));
  try {
    if (snapshot) {
      copyEvidence(evidenceDir(snapshot), staging);
      if (checkout) restoreCheckout(staging, snapshot, work);
    }
    renameSync(staging, work);
  } finally { rmSync(staging, { recursive: true, force: true }); }
}

// Reconciliation can resume an in-flight PR after the originating run has
// finished. Give it a private restoration so it cannot replace a retry's
// working tree or change the saved end-of-run state.
export function withRcaSnapshot(job, action) {
  const snapshot = latestRcaSnapshot(job.artifacts);
  requireThat(snapshot, 'Missing retained RCA workspace', EXIT.transient);
  const scratch = mkdtempSync(join(dirname(job.work), '.reconcile-'));
  try {
    const work = join(scratch, 'work');
    restoreRcaWorkspace(work, snapshot, { checkout: job.action === 'fix_pr' });
    return action(work);
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}
