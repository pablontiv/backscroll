import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, test } from 'vitest';

import { readStagedNotice, stubT3 } from '../test/fixtures/t3-notice.js';
import routing from './routing.json' with { type: 'json' };

const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url));
const attempt = JSON.stringify({ cause: { evidence: 'Rejected fixture lease' },
  change: 'Checked the scope', replay: 'Validation failed again' });
const metadata = ['--repo', 'owner/repo', '--dag', 'sample-experiment', '--run-id', 'sample-run', '--issue', '42'];
const notice = 'Experiment verdict: PASS\nLog excerpt: read /tmp/example.log\n\n';
let root: string;
let store: string;
let t3: ReturnType<typeof stubT3>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'notify-test-'));
  // The experiment's TMPDIR can sit below the delivery lane's .dagu/lane.env.
  mkdirSync(join(root, '.git'));
  store = join(root, '.local/state/a4s/handoffs/open/repo');
  t3 = stubT3(root);
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

function notify(input: string, flags = metadata, env = {}) {
  return spawnSync(process.execPath, [cli, 'notify', '--required', '--project', root, '--title', 'Canary', ...flags], {
    env: { ...process.env, ...t3.env, T3_NOTIFY_MAX_SENDS: '5', RCA_GATE_DIR: join(root, 'gate'), ...env },
    input, encoding: 'utf8',
  });
}

const callsMade = (): [string, string][] => t3.calls().map(({ args, body }) => [args[1], body]);
const providers = () => t3.calls().map(({ args }) => args[args.indexOf('--provider') + 1]);

function stagedNotice(path: string) {
  expect(path).toMatch(/^Execute this handoff: \/[^\n]+\/HANDOFF\.md$/);
  return readStagedNotice(path);
}

test('stages a new notice, reuses it after a failed start, and sends plain text to the existing thread', () => {
  t3.installStage();
  const flags = [...metadata, '--state-file', join(root, 'thread')];
  expect(notify(notice, flags, { T3_START_FAIL: '1' }).status).toBe(75);
  const result = notify(notice, flags);
  expect(result.status, result.stderr).toBe(0);
  const [first, second] = callsMade();
  expect(callsMade()).toHaveLength(2);
  expect(first[0]).toBe('start');
  expect(second).toEqual(first);
  expect(readdirSync(store)).toHaveLength(1);
  const { brief, attachment } = stagedNotice(second[1]);
  for (const field of ['From', 'Target', 'Result needed by source', 'Approval', 'Goal', 'State and evidence', 'Inputs', 'Plan', 'Limits', 'Report']) {
    expect(brief).toMatch(new RegExp(`^${field}: .+`, 'm'));
  }
  expect(brief).toContain('\nTarget: ops\n');
  expect(brief).toContain('\nApproval: none\n');
  expect(brief).toContain('Repo owner/repo, DAG sample-experiment, run sample-run, issue #42.');
  expect(brief).toContain('[Full notice](files/notice.txt)');
  expect(brief).not.toContain('/tmp/');
  expect(attachment).toBe(notice);

  const update = 'Experiment verdict: PASS\nNew evidence\n';
  expect(notify(update, flags).status).toBe(0);
  expect(callsMade()).toEqual([first, second, ['send', update]]);
  expect(readdirSync(store)).toHaveLength(1);
});

test.each(['[dag-rca]', '[dag-rca-agent]'])('stages %s only after gate admission', label => {
  t3.installStage();
  // Both old label-only callers and new purpose-aware RCA callers use the gate.
  const flags = ['--attempt-record', attempt, ...(label === '[dag-rca]' ? ['--purpose', 'rca-recovery'] : [])];
  const incident = (n: number) => `${label}\ndag: sample\nrepo: owner/repo\nrun_id: run-${n}\nissue: 42\ncause_key: fixture\n${notice}`;
  for (const n of [1, 2]) {
    const result = notify(incident(n), flags);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain(`suppressed ${label}`);
    expect(callsMade()).toEqual([]);
    expect(existsSync(store)).toBe(false);
  }
  const result = notify(incident(3), flags);
  expect(result.status, result.stderr).toBe(0);
  expect(callsMade()).toHaveLength(1);
  const [[action, body]] = callsMade();
  expect(action).toBe('start');
  const { brief, attachment } = stagedNotice(body);
  expect(brief).toContain(label);
  expect(brief).toContain('Apply dag-rca.');
  expect(brief).toContain('Target: ops\n');
  expect(brief).toContain('Approval: none\n');
  expect(brief).toContain('A retry, fix or enrollment requires the applicable execution profile and existing RCA authority.');
  expect(providers()).toEqual(['claude-ops']);
  expect(notify(incident(3), flags).status).toBe(0);
  expect(callsMade()).toHaveLength(1);
  expect(brief).toContain('Repo owner/repo, DAG sample, run run-3, issue #42.');
  expect(attachment.startsWith(incident(3))).toBe(true);
  expect(attachment).toContain('RCA routing parent for Phase 2:');
});

test.each([
  { kind: 'missing script', diagnostic: 'ENOENT' },
  { kind: 'stage failure', diagnostic: 'fixture staging error' },
])('starts once with the original text after $kind', ({ kind, diagnostic }) => {
  if (kind === 'stage failure') {
    mkdirSync(t3.stageDir, { recursive: true });
    writeFileSync(join(t3.stageDir, 'handoff.mjs'), 'console.error("fixture staging error"); process.exit(1);\n');
  }
  const result = notify(notice);
  expect(result.status, result.stderr).toBe(0);
  expect(result.stderr).toContain('could not stage handoff');
  expect(result.stderr).toContain(diagnostic);
  expect(callsMade()).toEqual([['start', notice]]);
});

test('missing stage support preserves decision scope and never sends to a prior Ops receipt', () => {
  const path = join(root, 'thread');
  const receipt = join(root, 'receipt');
  const flags = [...metadata, '--state-file', path, '--untracked-start-file', receipt];
  expect(notify(notice, flags).status).toBe(0);
  // A prior untracked start also belongs to the old purpose.
  writeFileSync(receipt, 'started\n');
  const decisionFlags = [...flags, '--purpose', 'experiment-decision'];
  const result = notify(notice, decisionFlags);
  expect(result.status, result.stderr).toBe(0);
  expect(result.stderr).toContain('could not stage handoff');
  expect(callsMade().map(([action]) => action)).toEqual(['start', 'start']);
  expect(providers()).toEqual(['claude-ops', 'claudeAgent']);
  const body = callsMade()[1][1];
  expect(body).toContain('Target: research\nApproval: none\n');
  expect(body).toContain('Decision only. Do not file an issue or make changes.');
  expect(body).toContain(notice.trim());
  const recorded = readFileSync(path, 'utf8');
  const rollback = { T3_NOTIFY_LEGACY_CLASSIFIER: '1' };
  expect(notify(notice, decisionFlags, rollback).status).toBe(0);
  expect(callsMade()).toHaveLength(2);
  expect(readFileSync(path, 'utf8')).toBe(recorded);
  expect(notify(notice, [...metadata, '--purpose', 'experiment-decision'], rollback).status).toBe(0);
  expect(providers().at(-1)).toBe('claude-ops');
  expect(callsMade().at(-1)?.[1]).toContain('Target: ops\nApproval: none\n');
});

test.each([true, false])('respects provider exclusions with an explicit handoff pool: %s', explicit => {
  t3.installStage();
  const { handoff: _, ...legacyPools } = routing.pools;
  const pools = { ...legacyPools, deep: ['agy-ops', 'claude-deep'], triage: ['codex-deep'] };
  const config = join(root, 'routing.json');
  const lane = join(root, 'lane.env');
  writeFileSync(lane, `ROUTING_CONFIG=${config}\nROUTING_PARENT_PROVIDER=anthropic\n`);
  const flags = [...metadata, '--lane', lane, '--purpose', 'experiment-decision'];
  if (explicit) {
    writeFileSync(config, JSON.stringify({ ...routing, pools: { ...pools, handoff: pools.deep } }));
    const result = notify(notice, flags);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('no eligible handoff provider');
    expect(callsMade()).toEqual([]);
  }
  writeFileSync(config, JSON.stringify({ ...routing, pools: explicit ? { ...pools, handoff: [...pools.deep, ...pools.triage] } : pools }));
  expect(notify(notice, flags).status).toBe(0);
  expect(providers()).toEqual(['codex']);
  expect(stagedNotice(callsMade()[0][1]).brief).toContain('Target: research\n');
});

test('a conflicting purpose cannot bypass RCA admission', () => {
  const result = notify('[dag-rca]\n', [...metadata, '--purpose', 'experiment-decision']);
  expect(result.status).toBe(64);
  expect(callsMade()).toEqual([]);
});
