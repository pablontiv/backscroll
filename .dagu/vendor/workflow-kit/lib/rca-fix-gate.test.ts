import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { git } from './delivery.mjs';
import { runFixGate } from './rca-fix-gate.mjs';

const probe = 'printf "verdict=%s marker=%s\\n" "${RCA_VERDICT_FILE-unset}" "$RCA_TEST_MARKER"\n';

test.each(['script', 'kit hooks'])('RCA fix gate (%s) does not inherit the live verdict file', kind => {
  const work = mkdtempSync(join(tmpdir(), 'rca-fix-gate-test-'));
  const verdict = join(work, 'live-verdict.json');
  vi.stubEnv('RCA_VERDICT_FILE', verdict);
  vi.stubEnv('RCA_TEST_MARKER', 'preserved');
  try {
    const path = join(work, 'checkout');
    const branch = 'rca-fixture';
    const repo = 'owner/example';
    mkdirSync(path);
    const gate = kind === 'script' ? { script: 'gate.sh' } : { lane: { root: path } };
    if (kind === 'script') {
      writeFileSync(join(path, 'gate.sh'), probe);
    } else {
      mkdirSync(join(path, '.dagu/hooks'), { recursive: true });
      writeFileSync(join(path, '.dagu/lane.env'), `LANE_NAME=example\nREPO_ROOT=${path}\nGH_REPO=${repo}\n`);
      for (const name of ['install', 'gate-code']) writeFileSync(join(path, `.dagu/hooks/${name}.sh`), probe);
    }
    git(path, ['init', '-b', branch]);
    git(path, ['add', '.']);
    const commit = (message: string) => git(path, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.org', 'commit', '-m', message]);
    commit('Initial fixture');
    const baseCommit = git(path, ['rev-parse', 'HEAD']).trim();
    writeFileSync(join(path, 'fix.txt'), 'fixed\n');
    git(path, ['add', 'fix.txt']);
    commit('Apply fix');
    const head = git(path, ['rev-parse', 'HEAD']).trim();

    runFixGate(gate, { runId: 'fixture' }, work, { path, baseCommit, repo }, head, branch);

    const observations = readFileSync(join(work, 'gate.log'), 'utf8').split('\n').filter(line => line.startsWith('verdict='));
    expect(observations).toEqual(Array(kind === 'script' ? 1 : 2).fill('verdict=unset marker=preserved'));
    expect(process.env.RCA_VERDICT_FILE).toBe(verdict);
  } finally {
    vi.unstubAllEnvs();
    rmSync(work, { recursive: true, force: true });
  }
});
