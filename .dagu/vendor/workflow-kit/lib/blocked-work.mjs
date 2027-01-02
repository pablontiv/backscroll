import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gitEnv, gitRun } from './delivery.mjs';
import { deliveryRunDir, oid, readBytes, readJson, writeJson } from './lane.mjs';
import { evidenceDigest, matchesEvidence } from './review.mjs';
import { atomicWrite, directory, identifier, requireThat, run } from './runtime.mjs';
import { parseBlock } from './harness-report.mjs';
import { deliveryScratch, removeDeliveryScratch } from './delivery-scratch.mjs';

export const artifactLimit = 64 * 1024 * 1024;
const patchFile = 'blocked-work.patch';
const recordFile = 'blocked-work.json';
const issueIndex = c => join(c.state, 'blocked-work');
const issuePointer = c => join(issueIndex(c), `${c.issue}.json`);

function snapshot(c, base) {
  removeDeliveryScratch(c.runState, 'blocked-work');
  const scratch = deliveryScratch(c.runState, 'blocked-work');
  try {
    // Snapshot final worktree contents without changing the real index or
    // writing new blobs to the checkout's object store before scanning.
    const objects = gitRun(c.path, ['rev-parse', '--path-format=absolute', '--git-path', 'objects'],
      { stdio: ['ignore', 'pipe', 'pipe'] });
    requireThat(objects.status === 0, 'Could not locate checkout objects');
    const store = join(scratch, 'objects');
    mkdirSync(join(store, 'info'), { recursive: true });
    writeFileSync(join(store, 'info', 'alternates'), `${objects.stdout.toString('utf8').trimEnd()}\n`);
    const env = { ...gitEnv(), GIT_OBJECT_DIRECTORY: store, GIT_INDEX_FILE: join(scratch, 'index') };
    const git = (args, input = undefined) => {
      const result = gitRun(c.path, ['--no-replace-objects', ...args], { env, input,
        stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
      requireThat(result.status === 0, 'Could not snapshot checkout');
      return result.stdout;
    };
    const ignoredPaths = ['ls-files', '--cached', '--ignored', '--exclude-standard', '-z'];
    git(['read-tree', base]);
    const ignoredBefore = git(ignoredPaths);
    git(['read-tree', 'HEAD']);
    git(['add', '--all']);
    // Also omit ignored paths already tracked, including deletions from base.
    const ignored = Buffer.concat([ignoredBefore, git(ignoredPaths)]);
    if (ignored.length) git(['--literal-pathspecs', 'reset', '-q', base, '--pathspec-from-file=-', '--pathspec-file-nul'], ignored);
    const patch = git(['diff', '--cached', '--no-ext-diff', '--no-textconv', '--no-renames', '--no-color',
      '--src-prefix=a/', '--dst-prefix=b/', '--binary', base]);
    if (!patch.length) return;
    requireThat(patch.length <= artifactLimit, 'Patch exceeds handoff size limit');

    // Scan additions with the same Git-aware scanner as the hooks, including
    // paths and already committed work. Scan the serialized patch too: it can
    // contain sensitive context or removed lines not scanned by Git mode.
    const tree = git(['write-tree']).toString('utf8').trim();
    const commit = git(['-c', 'user.name=Workflow Kit', '-c', 'user.email=workflow-kit@localhost',
      '-c', 'commit.gpgSign=false', 'commit-tree', tree, '-p', base, '-m', 'Blocked work snapshot']).toString('utf8').trim();
    for (const { args, input } of [
      { args: ['git', `--log-opts=${base}..${commit}`, '.'], input: undefined },
      { args: ['stdin'], input: patch },
    ]) {
      const scan = run('gitleaks', ['--no-banner', '--redact', '--log-level', 'error', ...args], {
        cwd: c.path, env, input, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      });
      // The Git scanner can report an internal Git error but return zero.
      requireThat(scan.status === 0 && !scan.stderr.length, 'Patch did not pass secret scanning');
    }
    return patch;
  } finally { removeDeliveryScratch(c.runState, 'blocked-work'); }
}

// Called with the checkout reservation and both cleanup locks held. Retention
// is best-effort: neither capture nor scanner failure may prevent cleanup.
export function retainBlockedWork(c) {
  try {
    const ledger = readJson(join(c.runState, 'attempt-ledger.json'));
    if (ledger?.result?.outcome === 'pass') {
      if (directory(issueIndex(c), { missing: true })) rmSync(issuePointer(c), { force: true });
      return;
    }
    const block = readJson(join(c.runState, 'harness-block.json'));
    if (!block || !['env', 'tool'].includes(block.kind) || block.run_id !== c.runId ||
        block.dag !== c.dag || block.issue !== Number(c.issue) || !identifier.test(ledger?.active ?? '')) return;
    const attempt = readJson(join(c.runState, 'attempts', ledger.active, 'state.json'));
    const base = attempt?.base ?? attempt?.implementationBase ?? readJson(join(c.runState, 'prepared.json'))?.base_commit;
    if (!oid.test(base ?? '') || !directory(c.path, { missing: true })) return;
    const patch = snapshot(c, base);
    if (!patch) return;
    atomicWrite(join(c.runState, patchFile), patch);
    writeJson(join(c.runState, recordFile), { repo: c.config.repo, issue: c.issue, base, kind: block.kind,
      summary: block.summary, digest: evidenceDigest(patch) });
    directory(issueIndex(c), { create: true });
    writeJson(issuePointer(c), { dag: c.dag, runId: c.runId });
  } catch { console.error('workflow-kit: blocked work could not be retained; continuing cleanup'); }
}

export function retainedProposal(c, issue) {
  try {
    if (!directory(issueIndex(c), { missing: true })) return;
    const pointer = readJson(issuePointer(c));
    if (!pointer || (pointer.runId === c.runId && pointer.dag === c.dag)) return;
    requireThat(identifier.test(pointer.dag ?? '') && identifier.test(pointer.runId ?? ''), 'Invalid blocked work pointer');
    const source = deliveryRunDir(c.state, pointer.dag, pointer.runId);
    directory(source);
    const record = readJson(join(source, recordFile));
    requireThat(record?.repo === c.config.repo && record.issue === c.issue && oid.test(record.base) &&
      ['env', 'tool'].includes(record.kind) && typeof record.summary === 'string' &&
      parseBlock(`VERDICT: BLOCKED ${record.kind}: ${record.summary}`)?.summary === record.summary, 'Invalid blocked work record');
    const patch = readBytes(join(source, patchFile), artifactLimit);
    requireThat(patch.length && matchesEvidence(patch, record.digest), 'Damaged blocked work patch');
    const old = readJson(join(source, 'issue.json'));
    requireThat(old?.number === Number(c.issue) && typeof old.body === 'string', 'Invalid blocked work issue snapshot');
    return { ...record, runId: pointer.runId, patch, previousBody: old.body !== JSON.parse(issue).body ? old.body : undefined };
  } catch { console.error('workflow-kit: saved blocked work is unavailable; starting without it'); }
}
