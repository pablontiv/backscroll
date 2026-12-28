import { readdirSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { parseEnv } from 'node:util';
import { postLandPending, postLandRecordName } from './delivery.mjs';
import { diskFloor } from './disk-floor.mjs';
import { loadLane, readFile, readJson } from './lane.mjs';
import { gateDir } from './rca-gate.mjs';
import { checked, directory, EXIT, identifier, lstat, positive, repoSlug, requireThat } from './runtime.mjs';

const host = /^[a-z0-9][a-z0-9_.-]*$/;
const object = value => value && typeof value === 'object' && !Array.isArray(value);

export function placementSettings(file) {
  if (!lstat(file)) return { worker: '', localLabels: [] };
  const env = parseEnv(readFile(file, 65536));
  const worker = (env.LANE_WORKER ?? '').trim().toLowerCase();
  requireThat(!worker || host.test(worker), 'Invalid LANE_WORKER');
  return { worker, localLabels: worker ? (env.LANE_LOCAL_LABELS ?? '').split(/[,\n]/)
    .map(label => label.trim().toLowerCase()).filter(Boolean) : [] };
}

/** The lane file in the worker's checkout, which can be at another path than the clone that holds `file`. */
export function workerLaneFile(file) {
  const { REPO_ROOT: root } = parseEnv(readFile(file, 65536));
  requireThat(root && isAbsolute(root), 'Placement requires the absolute worker REPO_ROOT');
  return join(root, '.dagu', 'lane.env');
}

// Each host reads its own records, without copying them over the other host's
// files. An empty directory is valid; an unreadable or malformed one is not.
function holds(file, expectedRepo, now = Date.now()) {
  const config = loadLane(file, process.env.A4S_DISPATCH_CLONES ? { REPO_ROOT: dirname(dirname(file)) } : {});
  requireThat(config.repo.toLowerCase() === expectedRepo.toLowerCase(), 'Placement lane repository mismatch');
  const issues = new Set();
  const service = join(config.state, 'service');
  if (directory(service, { missing: true })) {
    const cooldowns = readJson(join(service, 'cooldowns.json'));
    if (cooldowns !== undefined) {
      requireThat(object(cooldowns), 'Invalid cooldown record');
      for (const [issue, record] of Object.entries(cooldowns)) {
        requireThat(positive.test(issue) && object(record) && identifier.test(record.runId ?? '') &&
          Number.isSafeInteger(record.until), 'Invalid issue cooldown');
        if (record.until > now) issues.add(issue);
      }
    }
  }
  const leases = join(config.state, 'reservations');
  if (directory(leases, { missing: true })) {
    for (const issue of readdirSync(leases).filter(name => positive.test(name))) {
      const lease = join(leases, issue);
      if (!lstat(lease)) continue;
      requireThat(identifier.test(readFile(lease, 1024).trim()), 'Invalid issue reservation');
      issues.add(issue);
    }
  }
  const queue = dirname(gateDir());
  if (directory(queue, { missing: true })) {
    for (const name of readdirSync(queue).filter(name => postLandRecordName.test(name))) {
      const record = readJson(join(queue, name));
      if (record === undefined) continue;
      requireThat(object(record) && typeof record.repo === 'string' && repoSlug.test(record.repo) &&
        typeof record.issue === 'string' && positive.test(record.issue), 'Invalid post-land hold');
      if (record.repo.toLowerCase() !== config.repo.toLowerCase()) continue;
      requireThat(['closed', 'holdDone', 'commentDone', 'noticeDone'].every(key =>
        record[key] === undefined || typeof record[key] === 'boolean'), 'Invalid post-land hold status');
      if (postLandPending(record)) issues.add(record.issue);
    }
  }
  return [...issues];
}

export function placement([action, file, repo, issue, expectedWorker]) {
  if (action === 'settings') return console.log(JSON.stringify(placementSettings(file)));
  if (action === 'worker-file') return console.log(workerLaneFile(file));
  if (action === 'holds') return console.log(JSON.stringify(holds(file, repo)));
  if (action === 'snapshot') return console.log(JSON.stringify({ holds: holds(file, repo), disk: diskFloor(issue).disk }));
  requireThat(action === 'destination' && positive.test(issue ?? ''), 'placement settings|holds|snapshot|destination');
  const { worker, localLabels } = placementSettings(file);
  requireThat(worker && worker === expectedWorker, 'Placement policy changed during selection', EXIT.transient);
  if (!localLabels.length) return console.log(worker);
  const result = JSON.parse(checked('gh', ['issue', 'view', issue, '--repo', repo, '--json', 'number,labels'],
    EXIT.transient, { env: { ...process.env, GH_PROMPT_DISABLED: '1' } }));
  requireThat(result?.number === Number(issue) && Array.isArray(result.labels) &&
    result.labels.every(label => typeof label?.name === 'string'), 'Placement could not verify issue labels', EXIT.transient);
  console.log(result.labels.some(({ name }) => localLabels.includes(name.toLowerCase())) ? '' : worker);
}
