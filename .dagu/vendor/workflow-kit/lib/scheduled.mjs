import { createHash } from 'node:crypto';
import { readlinkSync, realpathSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { daguAuthority } from './authority.mjs';
import { remoteDagu } from './dagu.mjs';
import { git } from './distribution.mjs';
import { oid, readFile, readJson, writeJson } from './lane.mjs';
import { sharedJournalDirectory } from './lane-registry.mjs';
import { auditRetention } from './retention.mjs';
import { directory, EXIT, locked, lstat, requireThat, run, withTemporaryDaguHome } from './runtime.mjs';
import { declaration, declarations, stem } from './operational-dags.mjs';
export const scheduledRecordName = /^scheduled-land-[a-f0-9]{64}\.json$/;
export const scheduledQueue = sharedJournalDirectory;
const digest = value => createHash('sha256').update(value).digest('hex');
export const scheduledPath = (repo, issue, queue = scheduledQueue()) =>
  join(queue, `scheduled-land-${digest(`${repo.toLowerCase()}#${issue}`)}.json`);
export const scheduledHold = (repo, issue) => readJson(scheduledPath(repo, issue));
const dagFile = /^[a-zA-Z0-9_-]+\.ya?ml$/;
export const scheduledPending = record => Boolean(record && !record.done && !record.forwarded);
export const scheduledUnavailable = 'The scheduled landing could not be confirmed at the configured Dagu authority. ' +
  'The issue remains open and the request will be retried.';
export const sameScheduledLanding = (record, commit) => record?.commit === commit || record?.priorCommits?.includes(commit);
const clock = value => typeof value === 'string' ? Date.parse(value) : NaN;
export const scheduledDeclarations = entries => new Map([...entries].filter(([, mode]) => mode !== 'operational'));

function tracked(root, ref, path) {
  const entry = git(root, ['ls-tree', ref, '--', path]).trimEnd();
  if (!entry) return undefined;
  const match = /^100(?:644|755) blob ([a-f0-9]{40})\t/.exec(entry);
  requireThat(match, `${path} must be a tracked regular file`, EXIT.reject);
  return match[1];
}
export function declarationsAt(root, ref) {
  const id = tracked(root, ref, declaration);
  return declarations(id && git(root, ['show', id]));
}
export function scheduledChanges(root, before, after) {
  const current = scheduledDeclarations(declarationsAt(root, after));
  if (!current.size) return [];
  const prior = declarationsAt(root, before);
  return [...current].flatMap(([file, approval]) => {
    const blob = tracked(root, after, `.dagu/${file}`);
    requireThat(blob, `Missing declared DAG .dagu/${file}`, EXIT.reject);
    return approval !== prior.get(file) || blob !== tracked(root, before, `.dagu/${file}`) ? [{ file, approval, blob }] : [];
  });
}
export const scheduledBlob = (root, file, ref = 'HEAD') => tracked(root, ref, `.dagu/${file}`);

export function landedScheduledChanges(root, { commit, comparisonBase, verifiedAt }) {
  requireThat(oid.test(commit), 'Invalid scheduled landing commit', EXIT.reject);
  // An already-delivered verdict reviews the named commit against its parent.
  // For a new delivery, the validated base covers every commit in the landing.
  if (verifiedAt) return scheduledChanges(root, `${commit}^`, commit);
  requireThat(oid.test(comparisonBase ?? '') && comparisonBase !== commit,
    'Missing or invalid scheduled landing comparison base', EXIT.reject);
  git(root, ['merge-base', '--is-ancestor', comparisonBase, commit]);
  return scheduledChanges(root, comparisonBase, commit);
}

// This journal is a delivery hold, not an inventory of registered DAGs. Keep it
// past worktree cleanup and publish it before attempting registration.
export function recordScheduledLanding(r, landing) {
  const path = scheduledPath(r.config.repo, r.issue);
  const previous = readJson(path);
  if (sameScheduledLanding(previous, landing.commit) || scheduledPending(previous)) return previous;
  if (!lstat(join(r.path, declaration))) return;
  try {
    // A squash result need not exist locally at close. Classify new deliveries
    // using the validated candidate, but journal the actual landed commit for the authority.
    const candidate = landing.verifiedAt ? landing : { ...landing, commit: git(r.path, ['rev-parse', 'HEAD']).trim() };
    if (!landedScheduledChanges(r.path, candidate).length) return;
  } catch { /* Unverified range or declaration; let the observer retry. */ }
  directory(scheduledQueue(), { create: true });
  return locked(`${path}.lock`, () => {
    const current = readJson(path);
    if (sameScheduledLanding(current, landing.commit) || scheduledPending(current)) return current;
    const authority = daguAuthority();
    const record = { ...landing, repo: r.config.repo, lane: r.config.name, base: r.config.base, root: r.config.root,
      issue: r.issue, dag: r.dag, runId: r.runId, authority: authority?.identity,
      workerRequest: remoteDagu() || Boolean(authority && authority.host !== hostname()),
      ...(current && { priorCommits: [...(current.priorCommits ?? []), current.commit] }) };
    writeJson(path, record);
    return record;
  });
}

// A worker can submit a request, but only the authority may register a DAG.
export function scheduledAuthority(dags, expected = undefined) {
  const authority = daguAuthority();
  const origin = URL.parse(process.env.A4S_DAGU_URL ?? '');
  const configured = process.env.DAGU_DAGS_DIR;
  // Legacy journals recorded just the host, even when readiness used a port.
  requireThat(!remoteDagu() && authority?.host === hostname() &&
    (!expected || expected === authority.identity || expected === authority.host),
    'Scheduled registration must run on the configured Dagu authority', EXIT.unavailable);
  requireThat(origin && ['http:', 'https:'].includes(origin.protocol) && ['127.0.0.1', '[::1]'].includes(origin.hostname) &&
    !origin.username && !origin.password && !origin.search && !origin.hash && origin.pathname === '/' &&
    configured && realpathSync(configured) === realpathSync(dags),
  'Scheduled registration requires the authority loopback API and its explicit DAGU_DAGS_DIR', EXIT.unavailable);
  const token = process.env.A4S_DAGU_API_TOKEN;
  async function api(path, body = undefined) {
    let response;
    try {
      response = await fetch(new URL(`/api/v1${path}`, origin), { redirect: 'error', cache: 'no-store',
        headers: { accept: 'application/json', ...(token && { authorization: `Bearer ${token}` }),
          ...(body && { 'content-type': 'application/json' }) },
        ...(body && { method: 'POST', body: JSON.stringify(body) }) });
    } catch { requireThat(false, 'Could not reach the configured Dagu authority', EXIT.transient); }
    requireThat(response.ok, `Dagu authority returned HTTP ${response.status}`, EXIT.transient);
    try { return await response.json(); }
    catch { requireThat(false, 'Invalid Dagu authority response', EXIT.transient); }
  }
  return { identity: authority.identity, api };
}

export async function verifyScheduledAuthority(authority, dags) {
  // Bind the API to the filesystem view before publishing a link. Dispatch is
  // the existing authority-local DAG, not a marker or a second registry.
  const anchor = ['dispatch.yaml', 'dispatch.yml'].map(file => join(dags, file)).find(file => lstat(file));
  const loaded = await authority.api('/dags/dispatch');
  requireThat(anchor && loaded.dag?.name === 'dispatch' && loaded.spec === readFile(realpathSync(anchor)),
    'Configured API does not load dispatch from the configured Dagu directory', EXIT.reject);
}

export const scheduledLinkTo = (dags, path, source) => lstat(path)?.isSymbolicLink() && resolve(dags, readlinkSync(path)) === source;
const schedule = dag => Array.isArray(dag?.schedule) && dag.schedule.length ? JSON.stringify(dag.schedule) : '';
const dagRoute = file => `/dags/${encodeURIComponent(stem(file))}`;

export async function observeLoaded(authority, dags, file, source, spec) {
  const loaded = await authority.api(dagRoute(file));
  requireThat(scheduledLinkTo(dags, join(dags, file), source) && realpathSync(join(dags, file)) === source &&
    loaded.dag?.name === stem(file) && loaded.spec === spec && schedule(loaded.dag) &&
    Array.isArray(loaded.errors) && !loaded.errors.length && typeof loaded.suspended === 'boolean' &&
    (loaded.suspended || Number.isFinite(clock(loaded.dag.nextRun))),
  `Authority did not load the owned source and start schedule for ${file}`, EXIT.transient);
  return { suspended: loaded.suspended, next: clock(loaded.dag.nextRun) };
}

function validateScheduled(source, file, spec) {
  const violations = auditRetention(spec);
  requireThat(!violations.length, `${file}:${violations[0]?.line}: ${violations[0]?.reason}`, EXIT.reject);
  return withTemporaryDaguHome(env => {
    const check = args => {
      const result = run('dagu', args, { env });
      requireThat(result.status === EXIT.pass, `Isolated Dagu ${args[0]} failed for ${file}`,
        result.status === EXIT.unavailable ? EXIT.unavailable : EXIT.reject);
      return result.stdout.toString('utf8');
    };
    check(['validate', source]);
    // Discover the actual name and next start offline. The primary API is
    // only for observing real, declared registrations, not validating specs.
    writeFileSync(join(env.DAGU_DAGS_DIR, file), spec);
    const rows = check(['ls', '--next', stem(file)])
      .trim().split(/\r?\n/).map(row => row.trim().split(/\s+/));
    const due = clock(rows[1]?.[1]);
    requireThat(rows.length === 2 && rows[1][0] === stem(file) && Number.isFinite(due),
      `${file} must load exactly one root DAG named ${stem(file)} with a start schedule`, EXIT.reject);
  });
}

async function inventory(authority) {
  const entries = [];
  for (let page = 1; ; page++) {
    const result = await authority.api(`/dags?page=${page}&perPage=100`);
    requireThat(Array.isArray(result.dags) && result.pagination?.currentPage === page &&
      typeof result.pagination?.hasNextPage === 'boolean', 'Incomplete authority DAG inventory', EXIT.transient);
    entries.push(...result.dags);
    if (!result.pagination.hasNextPage) return entries;
  }
}

// Call under setup's checkout and authority directory locks. Never remove or
// replace an existing DAG entry, or touch Dagu's suspension or history data.
export async function registerScheduled(target, dags, declarations, write, authority, beforeLink = undefined) {
  await verifyScheduledAuthority(authority, dags);
  const catalog = await inventory(authority);
  const prepared = [];
  for (const [file, approval] of declarations) {
    requireThat(dagFile.test(file), 'Invalid scheduled DAG filename');
    const source = join(target, '.dagu', file);
    const dest = join(dags, file);
    const existing = lstat(dest);
    const owned = scheduledLinkTo(dags, dest, source);
    if (approval === 'pending-host-approval') {
      const alternate = join(dags, stem(file) + (file.endsWith('.yaml') ? '.yml' : '.yaml'));
      requireThat(!owned && !scheduledLinkTo(dags, alternate, source), `${file} is linked but declared pending host approval`, EXIT.reject);
      continue;
    }
    const alternate = join(dags, stem(file) + (file.endsWith('.yaml') ? '.yml' : '.yaml'));
    requireThat((!existing || owned) && !lstat(alternate) && catalog.every(item =>
      (item.fileName !== stem(file) && item.dag?.name !== stem(file)) ||
      (owned && item.fileName === stem(file) && item.dag?.name === stem(file))), `Conflicting DAG registration for ${file}`, EXIT.reject);
    requireThat(lstat(source)?.isFile() && realpathSync(source) === source && scheduledBlob(target, file),
      `Expected a landed regular DAG file: ${file}`, EXIT.reject);
    const spec = readFile(source);
    validateScheduled(source, file, spec);
    prepared.push({ file, source, dest, owned, spec, digest: digest(spec) });
  }
  const added = [];
  const observations = {};
  try {
    for (const item of prepared) {
      if (!write) continue;
      const { file, source, dest, owned, spec, digest } = item;
      // Record admission before linking; read the actual due time from the
      // authority after linking (its timezone can differ from the check's).
      beforeLink?.(file, { since: Date.now(), digest });
      if (!owned) {
        symlinkSync(source, dest); // EEXIST is a collision, not permission to replace.
        added.push(item);
      }
      observations[file] = await observeLoaded(authority, dags, file, source, spec);
    }
  } catch (error) {
    for (const { dest, source } of added) if (scheduledLinkTo(dags, dest, source)) unlinkSync(dest);
    throw error;
  }
  return { linked: prepared.filter(row => !row.owned).map(row => row.file), observations };
}

export async function scheduledHistory(authority, file, since) {
  const name = encodeURIComponent(stem(file));
  const rows = [];
  const cursors = new Set();
  let cursor = '';
  do {
    const data = await authority.api(`/dag-runs?name=${name}&fromDate=${Math.floor(since / 1000)}&limit=100` +
      (cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''));
    requireThat(Array.isArray(data.dagRuns) && (!data.nextCursor || (typeof data.nextCursor === 'string' && !cursors.has(data.nextCursor))),
      'Incomplete authority run history', EXIT.transient);
    // Automatic catch-up is scheduled work only for a slot after this landing;
    // a fresh start timestamp does not make an older slot eligible.
    rows.push(...data.dagRuns.filter(row => row.name === stem(file) && ['scheduler', 'catchup'].includes(row.triggerType) &&
      typeof row.dagRunId === 'string' && row.dagRunId && clock(row.scheduleTime) >= since &&
      (!row.startedAt || clock(row.startedAt) >= since)));
    cursor = data.nextCursor;
    cursors.add(cursor);
  } while (cursor);
  return rows.sort((a, b) => clock(a.scheduleTime) - clock(b.scheduleTime));
}

export async function sameRunSpec(authority, file, runId, expected) {
  const result = await authority.api(`/dag-runs/${encodeURIComponent(stem(file))}/${encodeURIComponent(runId)}/spec`);
  return typeof result.spec === 'string' && digest(result.spec) === expected;
}
