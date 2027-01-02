import { mkdirSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWrite, checked, directory, EXIT, identifier, KitError, locked, lstat, positive, removeOwnedTree, requireThat, run, text, withTemporaryDaguHome, writableDirectories } from './runtime.mjs';
import { context, emit, json, linkedWorktree, lostDeliveryDirectory, oid, readFile, readJson, reservationOwner, sharedDeliveryDag, writeJson } from './lane.mjs';
import { dagsDirectory, registeredLaneFile } from './lane-registry.mjs';
import { coolingDown } from './cooldown.mjs';
import { experimentLadderHolds } from './experiment-holds.mjs';
import { cliCorrection, correctionRunId, repairClaim, repairIssueDigest } from './experiment-repair.mjs';
import { findIssue, ineligibleMessage } from './select.mjs';
import { issueRouting } from './issue-routing.mjs';
import { kitUpgradeDir, upgradeLabel } from './kit-admission.mjs';
import { bindVendorEngine, vendorEngineRelease, verifyVendorAdmission } from './vendor-engine.mjs';
import { requestIssueHygiene } from './issue-hygiene.mjs';
import { postLandHostSetup, postLandHostSetupHeading } from './issue-shape.mjs';
import { recoveryStatusNotice } from './t3-notice.mjs';
import { recordScheduledLanding, scheduledHold, scheduledPath, scheduledPending } from './scheduled.mjs';
import { forwardScheduled } from './scheduled-request.mjs';
import { createHash } from 'node:crypto';
import { prune } from './prune.mjs';
import { deliveryScratch, removeDeliveryScratch, removeRunScratch } from './delivery-scratch.mjs';
import { retainBlockedWork } from './blocked-work.mjs';
import { activePostLand, inPostLandCycle, postLandCycle, postLandHold, postLandPath, postLandPending, postLandQueue,
  postLandRecordName } from './post-land.mjs';

export function gh(c, args, overrides = {}) {
  return checked('gh', args, EXIT.transient, { env: { ...process.env, GH_PROMPT_DISABLED: '1' }, ...overrides });
}
export function issueView(c, fields = 'number,title,body,labels,state,url,comments') {
  return json(gh(c, ['issue', 'view', c.issue, '--repo', c.config.repo, '--json', fields]));
}
const issueUrl = c => `https://github.com/${c.config.repo}/issues/${c.issue}`;

const afterHold = c => join(c.state, 'lane-after', c.issue);
export const launchCustody = c => join(c.config.experimentState, 'launch-custody', c.issue);
const continuation = c => !c.experiment && sharedDeliveryDag(c.dag) && readJson(join(c.runState, 'experiment-continuation.json'));
const leaseState = c => c.experiment && c.dag === 'experiment' && c.config.experimentContinueDelivery ? c.config.state : c.state;

function skipDelivery(c) {
  const cooldown = coolingDown(c.config.state, c.issue);
  return number => {
    const scheduled = scheduledHold(c.config.repo, number);
    const issue = String(number);
    if (scheduledPending(scheduled)) return 'hold:scheduled';
    if (lstat(afterHold({ ...c, issue }))) return 'hold:lane-after';
    if (lstat(launchCustody({ ...c, issue }))) return 'hold:launch-custody';
    if (cooldown(number)) return 'hold:cooldown';
  };
}

function skipExperiment(c) {
  if (c.dag !== 'experiment') {
    const cooldown = coolingDown(c.state, c.issue);
    return number => cooldown(number) ? 'hold:cooldown' : undefined;
  }
  // Read the ladder before findIssue reads GitHub. A settled ladder has
  // already confirmed blocked, so a stale pre-settlement label read cannot
  // release the issue at the same instant as the authority releases its hold.
  const pending = experimentLadderHolds(c.config.name);
  const cooldown = coolingDown(c.state);
  return number => {
    if (pending.has(String(number))) return 'hold:experiment-ladder';
    if (cooldown(number)) return 'hold:cooldown';
    if (lstat(launchCustody({ ...c, issue: String(number) }))) return 'hold:launch-custody';
  };
}

// Both routes compare the same admissible queue. Dispatch can add its
// worker-side exclusions; the frozen run re-reads its own state and GitHub.
function skipRouted(c, excluded = new Set()) {
  const delivery = skipDelivery({ ...c, state: c.config.state });
  const experiment = skipExperiment({ ...c, dag: 'experiment', state: c.config.experimentState });
  return number => {
    const issue = String(number);
    const lease = join(c.config.state, 'reservations', issue);
    if (excluded.has(issue)) return 'hold:dispatch-exclusion';
    return delivery(number) ?? experiment(number) ??
      (lstat(lease) && (!c.runId || !ownsLease(c, lease)) ? 'hold:reservation' : undefined);
  };
}

export function selectDispatchedRoute(config, mode, excluded, lanePath, issue = undefined) {
  const routing = issueRouting(config, lanePath);
  requireThat(routing, 'Lane has no experiment classifier');
  const c = { config, issue };
  return findIssue(config.repo, mode, issue, undefined, upgradeDir(c), release => admitsEngine(c, release),
    undefined, skipRouted(c, excluded), routing).number;
}

/** @param {{number?: number, reason?: string}} selection */
function emitSelection({ number, reason }) {
  if (reason) console.error(`workflow-kit: ${ineligibleMessage(reason)}`);
  emit({ number: number ?? 0 });
}

export function selectRun(c) {
  if (continuation(c)) {
    checkContinuation(c);
    return emitSelection(eligibleContinuation(c));
  }
  if (c.experiment && c.config.experimentLiveHost && !c.issue) return emit({ number: 0 });
  const routing = runRouting(c);
  emitSelection(findIssue(c.config.repo, c.experiment ? 'experiment' : 'delivery', c.issue,
    c.experiment ? undefined : () => requestIssueHygiene(c.config), upgradeDir(c), upgrade => admitsEngine(c, upgrade),
    undefined, selectionHolds(c, routing), routing));
}

function owned(c, issue) {
  requireThat(/^[1-9][0-9]*$/.test(issue), 'Missing reserved issue');
  const name = `${c.experiment ? 'experiment' : 'issue'}-${issue}-${c.runId}`;
  const path = join(c.config.root, '.dagu', 'worktrees', name);
  const branch = `${c.config.prefix}${name}`;
  requireThat(branch !== c.config.base, 'Reserved branch would collide with the base');
  requireThat([c.state, c.config.lanePath].every(dir => dir !== path && !dir.startsWith(`${path}/`)),
    'State and trusted lane scripts must be outside the candidate checkout');
  return { issue, path, branch, checkout: checkoutMode(c) };
}

// Only the shared delivery graph runs Dagu's git.worktree.add before prepare;
// the legacy per-lane DAGs and experiments keep the kit-created worktree.
const checkoutMode = c => c.config.checkout === 'dagu-worktree' && (c.experiment || !sharedDeliveryDag(c.dag))
  ? 'worktree' : c.config.checkout;

const upgradeDir = c => kitUpgradeDir(c.config.env.KIT_UPGRADE_DIR || undefined);
const frozenVendor = c => c.config.env.KIT_UPGRADE_ENGINE === 'frozen-v1';
function admitsEngine(c, upgrade) {
  if (!frozenVendor(c)) return true;
  try { vendorEngineRelease(upgrade); }
  catch (error) {
    console.error(`workflow-kit: holding kit upgrade: ${error.message}`);
    return false;
  }
  return true;
}

const sameUpgrade = (a, b) => a?.source === b?.source && a?.publication === b?.publication && a?.version === b?.version;

const cleanStopPath = c => join(c.runState, 'selection-stop.json');

function stopIneligible(c, detail, cleanStop = true) {
  if (!cleanStop) throw new KitError(EXIT.transient, ineligibleMessage(detail));
  directory(c.runState, { create: true });
  writeJson(cleanStopPath(c), { issue: c.issue, step: c.step, reason: 'ineligible', detail });
  throw new KitError(EXIT.ineligible, ineligibleMessage(detail));
}

function runRouting(c, continuing = false) {
  const routing = issueRouting(c.config, c.config.lanePath, continuing);
  requireThat(!routing || (c.experiment ? c.dag === 'experiment' : sharedDeliveryDag(c.dag)),
    'EXPERIMENT_CLASSIFIER requires the shared entry points');
  return routing;
}

function selectionHolds(c, routing) {
  const skip = routing ? skipRouted(c) : c.experiment ? skipExperiment(c) : skipDelivery(c);
  return number => {
    const hold = skip(number);
    if (hold) return hold;
    if ((c.experiment && c.dag !== 'experiment') || !c.config.experimentCliRepair) return;
    const claim = repairClaim({ ...c, issue: String(number) });
    if (claim && (!c.experiment || !claim.settled ||
      (claim.commit && !claim.dispatched && c.runId !== correctionRunId(claim.repair)))) return 'hold:repair-claim';
  };
}

function eligibleUpgrade(c, cleanStop = undefined) {
  const stopped = cleanStop && directory(c.runState, { missing: true }) && readJson(cleanStopPath(c));
  if (stopped) throw new KitError(EXIT.ineligible, ineligibleMessage(text(stopped.detail) ? stopped.detail : undefined));
  if (continuation(c)) {
    checkContinuation(c);
    const { number, reason } = eligibleContinuation(c);
    if (number === undefined) stopIneligible(c, reason, cleanStop ?? true);
    return;
  }
  let upgrade;
  const routing = runRouting(c);
  const { reason } = findIssue(c.config.repo, c.experiment ? 'experiment' : 'delivery', c.issue,
    undefined, upgradeDir(c), (release, number) => {
      if (String(number) !== c.issue) return admitsEngine(c, release);
      upgrade = release;
    }, () => {
      // A worker authorization/publication problem is not GitHub ineligibility.
      throw new KitError(EXIT.transient, 'Kit upgrade admission failed; see selector hold diagnostics');
    }, selectionHolds(c, routing), routing);
  if (reason) stopIneligible(c, reason, cleanStop ?? false);
  return upgrade;
}

export function requireReservedUpgrade(c, cleanStop = undefined) {
  requireThat(sameUpgrade(c.upgrade, eligibleUpgrade(c, cleanStop)),
    'Kit upgrade authorization changed; start a fresh run for the new publication', EXIT.transient);
  if (c.upgrade?.engineDigest !== undefined) verifyVendorAdmission(c, c.upgrade, upgradeDir(c));
}

const leaseOwner = c => {
  const inherited = continuation(c);
  return inherited ? reservationOwner('experiment', inherited.runId) :
    reservationOwner(c.experiment && c.dag !== 'experiment' ? '' : c.dag, c.runId);
};

function checkContinuation(c) {
  const parent = continuation(c);
  requireThat(parent?.issue === c.issue && c.config.experimentContinueDelivery && identifier.test(parent.runId) &&
    ownsLease(c, join(c.config.state, 'reservations', c.issue)), 'Missing approved experiment reservation', EXIT.unavailable);
}
function eligibleContinuation(c) {
  const routing = runRouting(c, true);
  return findIssue(c.config.repo, 'experiment', c.issue, undefined, undefined, undefined, undefined,
    routing ? skipRouted(c) : skipDelivery(c), routing);
}

const ownsLease = (c, path) => Boolean(lstat(path)) && readFile(path, 1024).trim() === leaseOwner(c);

export function reserve(c, cleanStop = true) {
  const r = owned(c, c.issue);
  const state = leaseState(c);
  directory(state, { create: true });
  locked(state, () => {
    // A reconciled root cannot reserve again after a late retry; dispatch
    // can use a fresh ID. A staged receipt with the lease intact is not a release.
    if (!c.experiment && lstat(join(lostDeliveryDirectory(c), 'release.json'))) {
      requireThat(ownsLease(c, join(state, 'reservations', r.issue)), 'Lost delivery was reconciled; use a fresh root run ID');
    }
    // Hygiene takes the same lock when publishing a split claim. Check
    // eligibility here so it cannot publish a claim between selection and lease.
    const upgrade = eligibleUpgrade(c, cleanStop);
    directory(c.runState, { create: true });
    directory(c.sessions, { create: true });
    directory(dirname(r.path), { create: true });
    const leases = join(state, 'reservations');
    directory(leases, { create: true });
    const lease = join(leases, r.issue);
    requireThat(!lstat(lease) || ownsLease(c, lease), 'Issue is reserved by another run', EXIT.transient);
    const existing = readJson(c.reservation);
    requireThat(!lstat(join(c.runState, 'cleaned.json')), 'Use a fresh root run ID after cleanup');
    if (existing) {
      requireThat(sameReservation(existing, r) && sameUpgrade(existing.upgrade, upgrade),
        'Run already owns a different checkout or kit publication', EXIT.transient);
      if (existing.upgrade?.engineDigest !== undefined) verifyVendorAdmission(c, existing.upgrade, upgradeDir(c));
    } else {
      requireThat(!lstat(r.path) && !lstat(join(c.runState, 'checkout-started')), 'Reserved checkout path already exists', EXIT.unavailable);
      const bound = upgrade && frozenVendor(c) ? bindVendorEngine(c, upgrade, upgradeDir(c)) : upgrade;
      writeJson(c.reservation, { ...r, upgrade: bound });
    }
    if (!continuation(c)) atomicWrite(lease, `${leaseOwner(c)}\n`);
  }, true);
  emit({ ...r, max_attempts: c.config.max, run_state: c.runState, sessions: c.sessions });
}

const sameReservation = (saved, expected) => Object.keys(expected).every(key => saved[key] === expected[key]);
function savedReservation(c, optional) {
  if (!directory(c.runState, { missing: true })) {
    requireThat(optional, 'Run has not been reserved');
    return;
  }
  const saved = readJson(c.reservation);
  if (optional && !saved) return;
  requireThat(saved && (!c.issue || saved.issue === c.issue), 'Run does not own the requested issue');
  const expected = owned(c, saved.issue);
  requireThat(sameReservation(saved, expected), 'Invalid checkout reservation');
  return { ...expected, upgrade: saved.upgrade };
}

export function reservation(c, optional = false) {
  const r = savedReservation(c, optional);
  if (r) directory(dirname(r.path));
  return r;
}

export function gitEnv() {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  for (const key of Object.keys(env)) {
    if (/^GIT_(?:DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|CONFIG(?:_COUNT|_KEY_\d+|_VALUE_\d+|_PARAMETERS)?)$/.test(key)) delete env[key];
  }
  return env;
}
export function gitRun(cwd, args, overrides = {}) {
  return run('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd, env: gitEnv(), ...overrides });
}
/** @param {number} [status] */
export function git(cwd, args, status = EXIT.unavailable) {
  const result = gitRun(cwd, args);
  requireThat(result.status === 0, `git ${args[0]} failed (${result.status})`, status);
  return result.stdout.toString('utf8');
}

export function cleanup(c, stopped = false, { deferCleaned = false } = {}) {
  const state = leaseState(c);
  if (!directory(state, { missing: true })) return;
  return locked(state, () => {
    const r = savedReservation(c, true);
    if (!r) {
      if (!stopped) return;
      const issue = readJson(join(c.runState, 'cleaned.json'))?.heldAfter;
      return issue && ownsAfterHold(c, readJson(afterHold({ ...c, issue }))) ? issue : undefined;
    }
    return locked(join(c.runState, '.run.lock'), () => {
      if (c.experiment && c.dag === 'experiment' && readJson(launchCustody({ ...c, issue: r.issue }))?.runId === c.runId) return;
      const leases = join(state, 'reservations');
      directory(leases);
      const lease = join(leases, r.issue);
      const owns = ownsLease(c, lease);
      if (!c.experiment && owns) retainBlockedWork({ ...c, ...r });
      // The state lock excludes new reservations until cleanup exits. Release
      // our lease before deletion so a failed deletion leaves only run-specific state.
      if (!continuation(c) && owns) rmSync(lease);
      directory(dirname(r.path), { missing: true });
      if (!c.experiment) removeRunScratch(c.runState);
      if (sharedDeliveryDag(c.dag) && !c.experiment || c.experiment && c.dag === 'experiment') {
        removeOwnedTree(privateLaneDagDir(c));
      }
      if (linkedWorktree(r.checkout)) {
        // Dagu's git.worktree.remove may already have removed both; each
        // removal below is conditional, so cleanup stays idempotent.
        // Use Git's registry rather than trusting candidate-controlled .git.
        const paths = git(c.config.root, ['worktree', 'list', '--porcelain', '-z']).split('\0');
        if (paths.includes(`worktree ${r.path}`)) {
          writableDirectories(r.path);
          git(c.config.root, ['worktree', 'remove', '--force', r.path]);
        }
        if (lstat(join(c.runState, 'checkout-started')) && gitRun(c.config.root, ['show-ref', '--verify', '--quiet', `refs/heads/${r.branch}`]).status === 0) {
          git(c.config.root, ['branch', '-D', '--', r.branch]);
        }
      }
      if (lstat(join(c.runState, 'checkout-started'))) removeOwnedTree(r.path);
      rmSync(join(c.runState, 'checkout-started'), { force: true });
      rmSync(join(c.runState, 'checkout-ready.json'), { force: true });
      rmSync(join(c.runState, 'prepared.json'), { force: true });
      const heldAfter = stopped && reconcileStoppedAfter({ ...c, issue: r.issue }) ? r.issue : undefined;
      if (!deferCleaned) writeJson(join(c.runState, 'cleaned.json'), heldAfter ? { heldAfter } : true);
      rmSync(c.reservation);
      return heldAfter;
    });
  }, true);
}

export function reservedRun(c) {
  directory(c.runState);
  const r = reservation(c);
  const leases = join(leaseState(c), 'reservations');
  directory(leases);
  requireThat(ownsLease(c, join(leases, r.issue)), 'Run lost the issue reservation', EXIT.transient);
  return { ...c, ...r };
}

export function withRun(c, action) {
  directory(c.runState);
  return locked(join(c.runState, '.run.lock'), () => action(reservedRun(c)));
}

/** The environment an unsandboxed lane hook receives. */
export function hookEnvironment(c, phase = c.step, env = {}) {
  return { ...gitEnv(), ...c.config.env, STATE_DIR: c.state, RUN_ID: c.runId, ISSUE_NUM: c.issue,
    RUN_STATE: c.runState, SESSIONS: c.sessions, WORKTREE: c.path, WORKTREE_BRANCH: c.branch,
    DRAFT_DIR: c.experiment ? join(c.runState, 'review') : '', HOOK_PHASE: phase, ...env };
}

export function hook(c, name, { required = false, phase = c.step, env = {}, sandbox = false, temporaryDaguHome = false, liveStderr = false } = {}) {
  const root = join(c.config.lanePath, 'hooks');
  const file = join(root, `${name}.sh`);
  if (!lstat(file)) {
    requireThat(!required, `Missing required lane hook: ${name}.sh`, EXIT.unavailable);
    return { status: EXIT.pass, output: '' };
  }
  directory(root);
  const script = readFile(file);
  const launch = hookEnv => run(sandbox ? 'sbx' : 'bash', sandbox
    ? ['agent-exp', '--', process.execPath, fileURLToPath(new URL('../cli.mjs', import.meta.url)), 'dagu-check', '--', 'bash', '-s', '--', phase]
    : ['--noprofile', '--norc', file, phase], {
    cwd: c.path, env: hookEnv,
    input: sandbox ? script : undefined, stdio: [sandbox ? 'pipe' : 'ignore', 'pipe', liveStderr ? 'inherit' : 'pipe'],
  });
  const hookEnv = sandbox ? { PATH: process.env.PATH, HOME: process.env.HOME, WORKFLOW_PHASE: phase } : hookEnvironment(c, phase, env);
  const check = temporaryDaguHome || name === 'gate-code';
  const result = !sandbox && check
    ? withTemporaryDaguHome(launch, hookEnv, { preserveToolEnv: name === 'gate-code' })
    : launch(hookEnv);
  const output = result.stdout.toString('utf8');
  const log = `${output}${result.stderr?.toString('utf8') ?? ''}`;
  const status = [0, 10, 11, 69, 75, 124].includes(result.status) ? result.status : EXIT.unavailable;
  return { status, output, log };
}

function resolveBase(c, supplied) {
  const base = c.config.base;
  if (!supplied) git(c.config.root, ['fetch', '--no-tags', 'origin', `+refs/heads/${base}:refs/remotes/origin/${base}`], EXIT.transient);
  const sha = git(c.config.root, ['rev-parse', '--verify', `${supplied ?? `refs/remotes/origin/${base}`}\u005e{commit}`]).trim();
  requireThat(oid.test(sha), 'Invalid resolved base', EXIT.unavailable);
  if (linkedWorktree(c.checkout)) {
    requireThat(gitRun(c.config.root, ['show-ref', '--verify', '--quiet', `refs/heads/${c.branch}`]).status === 1,
      'Reserved branch already exists', EXIT.unavailable);
  }
  return sha;
}

const startedBase = c => {
  const start = join(c.runState, 'checkout-started');
  if (!lstat(start)) return;
  const sha = readFile(start, 128).trim();
  requireThat(oid.test(sha), 'Invalid pinned checkout base', EXIT.unavailable);
  return sha;
};

/**
 * Pin the base and name the worktree for Dagu's git.worktree.add. Retries reuse
 * the recorded pin: checkout-started is written before Dagu can create
 * anything, so cleanup owns a partial worktree or branch from that point.
 */
export function pinCheckout(c) {
  const native = c.checkout === 'dagu-worktree';
  const out = { native, root: c.config.root, path: c.path, branch: c.branch, base_commit: '' };
  if (!native) return emit(out);
  const supplied = c.values['base-commit'] ?? process.env.BASE_COMMIT;
  requireThat(!supplied || oid.test(supplied), 'Invalid pinned base commit');
  const done = readJson(join(c.runState, 'prepared.json')) ?? readJson(join(c.runState, 'checkout-ready.json'));
  let sha = done?.base_commit ?? startedBase(c);
  if (!sha) {
    requireThat(!lstat(c.path), 'Reserved checkout path already exists', EXIT.unavailable);
    sha = resolveBase(c, supplied);
    atomicWrite(join(c.runState, 'checkout-started'), `${sha}\n`);
  }
  requireThat(oid.test(sha) && (!supplied || supplied === sha), 'Conflicting checkout pin');
  emit({ ...out, base_commit: sha });
}

/** @returns {Record<string, string>[]} Git's worktree registry for the primary repository. */
function worktreeRegistry(root) {
  const records = [];
  let record;
  for (const field of git(root, ['worktree', 'list', '--porcelain', '-z']).split('\0')) {
    if (!field) { record = undefined; continue; }
    if (!record) records.push(record = {});
    const space = field.indexOf(' ');
    record[space < 0 ? field : field.slice(0, space)] = space < 0 ? 'true' : field.slice(space + 1);
  }
  return records;
}

// Adopt the worktree Dagu created: trust Git's registry in the primary
// repository, not candidate-controlled files, then verify the checkout itself.
export function adoptCheckout(c, supplied) {
  const sha = startedBase(c);
  requireThat(sha, 'Dagu worktree has no pinned base; run pin-checkout before git.worktree.add', EXIT.unavailable);
  requireThat(!supplied || supplied === sha, 'Conflicting prepare retry');
  verifyAdopted(c, sha, true);
  return finishCheckout(c, sha);
}

/**
 * Check that the reserved path is still the linked worktree Dagu created, on
 * the reserved branch at the pinned base. A missing or broken .git would make
 * Git fall back to an enclosing repository, so compare the checkout's own top
 * level, Git directory and symbolic HEAD, not just the registry. Retries of
 * prepare repeat this without the clean check: hooks may leave install output.
 */
function verifyAdopted(c, sha, clean) {
  requireThat(lstat(c.path)?.isDirectory() && lstat(join(c.path, '.git'))?.isFile(),
    'Dagu did not create the reserved worktree', EXIT.unavailable);
  const real = realpathSync(c.path);
  const paths = new Set([c.path, real]);
  const entry = worktreeRegistry(c.config.root).find(record => paths.has(record.worktree));
  requireThat(entry && !entry.prunable, 'Reserved checkout is not a linked worktree of the primary repository', EXIT.unavailable);
  requireThat(entry.branch === `refs/heads/${c.branch}` && !entry.detached, 'Dagu worktree is not on the reserved branch', EXIT.unavailable);
  requireThat(entry.HEAD === sha, 'Dagu worktree is not at the pinned base', EXIT.unavailable);
  const [top, gitDir, common] = git(c.path, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-dir', '--git-common-dir'])
    .trim().split('\n');
  const primary = git(c.config.root, ['rev-parse', '--path-format=absolute', '--git-common-dir']).trim();
  requireThat(top === real && realpathSync(common) === realpathSync(primary) &&
    dirname(realpathSync(gitDir)) === join(realpathSync(primary), 'worktrees'),
  'Reserved checkout does not resolve to its own linked worktree', EXIT.unavailable);
  requireThat(git(c.path, ['symbolic-ref', '--quiet', 'HEAD']).trim() === `refs/heads/${c.branch}`,
    'Dagu worktree HEAD is not the reserved branch', EXIT.unavailable);
  requireThat(git(c.path, ['rev-parse', '--verify', 'HEAD\u005e{commit}']).trim() === sha, 'Dagu worktree HEAD is not the pinned base', EXIT.unavailable);
  if (clean) requireThat(git(c.path, ['status', '--porcelain=v1', '-z', '--untracked-files=all']) === '', 'Dagu worktree is not clean', EXIT.unavailable);
}

function createCheckout(c, supplied) {
  const start = join(c.runState, 'checkout-started');
  requireThat(!lstat(c.path) && !lstat(start), 'Checkout already exists or preparation was interrupted; clean up before retrying', EXIT.unavailable);
  const base = c.config.base;
  const sha = resolveBase(c, supplied);
  atomicWrite(start, `${sha}\n`);
  if (c.checkout === 'worktree') {
    git(c.config.root, ['worktree', 'add', '-b', c.branch, c.path, sha]);
  } else {
    const url = git(c.config.root, ['remote', 'get-url', 'origin']).trim();
    // A relative filesystem remote is relative to the primary checkout, not
    // to the run-owned checkout. Keep SSH/scp-style and scheme URLs intact.
    const origin = /^([^/:]+:|\/)/.test(url) ? url : resolve(c.config.root, url);
    mkdirSync(c.path, { mode: 0o700 });
    git(c.path, ['init', '--quiet', '--template=', `--initial-branch=${c.branch}`]);
    git(c.path, ['fetch', '--no-tags', '--', c.config.root, sha]);
    git(c.path, ['remote', 'add', 'origin', origin]);
    git(c.path, ['update-ref', `refs/remotes/origin/${base}`, sha]);
    const name = gitRun(c.config.root, ['config', '--get', 'user.name']).stdout.toString('utf8').trim();
    const email = gitRun(c.config.root, ['config', '--get', 'user.email']).stdout.toString('utf8').trim();
    git(c.path, ['config', 'user.name', name || 'Workflow Kit']);
    git(c.path, ['config', 'user.email', email || 'workflow-kit@localhost']);
    git(c.path, ['config', 'core.excludesFile', '/dev/null']);
    git(c.path, ['config', 'core.attributesFile', '/dev/null']);
    git(c.path, ['reset', '--hard', sha]);
  }
  return finishCheckout(c, sha);
}

function finishCheckout(c, sha) {
  const roles = c.experiment ? ['runner', 'reviewer'] : ['implement', 'qa', 'experiment_author'];
  for (const role of roles) directory(join(c.sessions, role), { create: true });
  if (c.experiment) directory(join(c.runState, 'review'), { create: true });
  function sbx(profile, args, cwd = c.path) {
    const result = run('sbx', [profile, '--', ...args], { cwd, env: { ...gitEnv(), GIT_CONFIG_GLOBAL: '/dev/null' } });
    process.stderr.write(result.stdout);
    requireThat(result.status === 0, `Managed Pi/Git preflight failed in ${profile}`, EXIT.unavailable);
  }
  if (c.config.sandbox === 'sbx') {
    sbx('agent-dev', ['pi', '--version']);
    sbx('agent-ro', ['pi', '--version'], c.experiment ? join(c.runState, 'review') : c.path);
    if (!c.experiment) {
      sbx('agent-dev', ['env', 'GIT_CONFIG_GLOBAL=/dev/null', 'git', '-c', 'core.hooksPath=/dev/null', 'commit', '--allow-empty', '-m', 'Sandbox Git preflight']);
      sbx('agent-ro', ['env', 'GIT_CONFIG_GLOBAL=/dev/null', 'git', 'log', '--oneline', `${sha}..HEAD`]);
      git(c.path, ['reset', '--soft', sha]);
    }
  }
  return { base_commit: sha, path: c.path, branch: c.branch };
}

export function prepareRun(c) {
  requireReservedUpgrade(c, true);
  const prepared = join(c.runState, 'prepared.json');
  const ready = join(c.runState, 'checkout-ready.json');
  const supplied = c.values['base-commit'] ?? process.env.BASE_COMMIT;
  requireThat(!supplied || oid.test(supplied), 'Invalid pinned base commit');
  const prior = readJson(prepared);
  const result = prior ?? readJson(ready) ?? (c.checkout === 'dagu-worktree' ? adoptCheckout : createCheckout)(c, supplied);
  const sha = result.base_commit;
  requireThat((!supplied || supplied === sha) && directory(c.path), 'Conflicting prepare retry');
  if (prior) return emit(prior);
  // A ready receipt from an interrupted prepare (e.g. a hook exiting 75) must
  // not skip identity checks before the hooks run again.
  if (c.checkout === 'dagu-worktree') verifyAdopted(c, sha, false);
  writeJson(ready, result);
  if (!c.experiment) {
    const directoryPath = join(c.config.lanePath, 'hooks');
    requireThat(directory(directoryPath, { missing: true }) && lstat(join(directoryPath, 'gate-code.sh'))?.isFile(),
      'Missing required lane hook: gate-code.sh', EXIT.unavailable);
  }
  if (c.experiment && c.dag === 'experiment') {
    const claim = repairClaim(c);
    requireThat(!claim?.commit || gitRun(c.path, ['merge-base', '--is-ancestor', claim.commit, sha]).status === 0,
      'Experiment base does not contain the landed CLI correction', EXIT.unavailable);
  }
  const env = { BASE_COMMIT: sha, ...(!c.experiment && { TMPDIR: deliveryScratch(c.runState, 'prepare') }) };
  try {
    for (const name of cliCorrection(c) ? ['install'] : ['preflight', 'install']) {
      const result = hook(c, name, { phase: 'prepare', env });
      if (result.log) process.stderr.write(result.log);
      requireThat(result.status === 0, `${name} failed during preparation`, result.status === EXIT.reject ? EXIT.unavailable : result.status);
    }
  } finally {
    if (!c.experiment) removeDeliveryScratch(c.runState, 'prepare');
  }
  requireReservedUpgrade(c, true);
  // The snapshot can observe changes made since the last census. Validate it
  // before interpreting any labels or state as a clean stop.
  const snapshot = issueView(c);
  requireThat(snapshot?.number === Number(c.issue) && ['OPEN', 'CLOSED'].includes(snapshot.state) &&
    typeof snapshot.url === 'string' && snapshot.url.toLowerCase() === issueUrl(c).toLowerCase() &&
    typeof snapshot.title === 'string' && typeof snapshot.body === 'string' && Array.isArray(snapshot.comments) &&
    Array.isArray(snapshot.labels) && snapshot.labels.every(label => text(label?.name)),
  'Selected issue snapshot is malformed', EXIT.transient);
  const correction = cliCorrection(c);
  if (correction && correction.issueDigest !== repairIssueDigest(snapshot)) stopIneligible(c, 'hold:repair-claim');
  const experiment = Boolean(c.experiment || continuation(c));
  const routing = runRouting(c);
  const labels = new Set(snapshot.labels.map(({ name }) => name));
  if (snapshot.state === 'CLOSED') stopIneligible(c, 'not-candidate:closed');
  if (labels.has('blocked')) stopIneligible(c, 'not-candidate:label');
  if (labels.has('deferred')) stopIneligible(c, 'not-candidate:deferred');
  if (labels.has('experiment') !== (experiment && !routing) || (experiment && labels.has(upgradeLabel))) {
    stopIneligible(c, 'not-candidate:label');
  }
  if (routing && routing.classify(snapshot) !== (experiment ? 'experiment' : 'delivery')) stopIneligible(c, 'not-candidate:route');
  requireThat(snapshot.labels.some(({ name }) => name === upgradeLabel) === Boolean(c.upgrade),
    'Kit upgrade authorization changed; start a fresh run for the new publication', EXIT.transient);
  writeJson(join(c.runState, 'issue.json'), snapshot);
  writeJson(prepared, result);
  emit(result);
}

// dag.run can load a dynamic external path only from the worker's DAG store.
// Stage a private copy of the frozen definition, outside normal discovery.
const privateLaneDagDir = c => join(dagsDirectory(), c.experiment ? '.experiment-runs' : '.delivery-runs', c.config.name, c.runId);

export function stageLaneDag(c, kind) {
  const key = `${kind.toUpperCase()}_SUB_DAG`;
  const name = c.config.env[key];
  if (!name) return '';
  requireThat(name === `${c.config.name}-${kind}`, `${key} must be <lane>-${kind}`);
  const source = join(c.config.lanePath, `${name}.yaml`);
  requireThat(lstat(source)?.isFile(), `Missing declared lane sub-DAG: ${name}.yaml`, EXIT.unavailable);
  const dir = privateLaneDagDir(c);
  directory(dir, { create: true });
  const path = join(dir, `${name}.yaml`);
  const definition = readFile(source);
  requireThat(kind !== 'experiment' || /^# a4s-experiment-subdag\r?$/m.test(definition),
    `${name}.yaml is not marked as an experiment sub-DAG`, EXIT.unavailable);
  requireThat(/^worker_selector:[ \t]+local[ \t]*(?:#.*)?\r?$/m.test(definition),
    `${name}.yaml must declare worker_selector: local to use the parent worker`, EXIT.unavailable);
  atomicWrite(path, definition);
  return path;
}

// A lane may refine the already admitted issue and attach opaque metadata.
// Persist the complete result once so both phases and all attempts see it.
function deliverySelection(c) {
  requireThat(sharedDeliveryDag(c.dag), 'Lane phases require shared delivery');
  if (c.config.env.EXPERIMENT_CLASSIFIER) requireReservedUpgrade(c, true);
  const file = join(c.runState, 'selection.json');
  if (cliCorrection(c)) {
    writeJson(file, { number: Number(c.issue) });
    return emit({ child: '', file, selected: true, integrated: false, correction: true });
  }
  const child = stageLaneDag(c, 'delivery');
  // A lane's delivery-before phase can run this child using the existing
  // worktree and lease. Do not enqueue a second, standalone experiment.
  if (c.config.env.EXPERIMENT_WITH_DELIVERY === 'true') {
    const dag = stageLaneDag(c, 'experiment');
    if (dag) writeJson(join(c.runState, 'experiment-child.json'), { dag });
  }
  const selector = c.config.env.DELIVERY_SELECTOR;
  let selection = readJson(file);
  if (selection === undefined) {
    selection = { number: Number(c.issue) };
    if (selector) {
      const path = resolve(c.config.lanePath, selector);
      requireThat(!isAbsolute(selector) && path.startsWith(`${c.config.lanePath}/`) &&
        lstat(path)?.isFile() && realpathSync(path).startsWith(`${c.config.lanePath}/`),
        'DELIVERY_SELECTOR must name a file in the frozen .dagu directory', EXIT.unavailable);
      const output = checked('bash', [path, '--lane', c.config.laneFile], EXIT.transient, {
        cwd: c.path, env: hookEnvironment(c, 'select', { REQUESTED_ISSUE: c.issue }), stdio: ['ignore', 'pipe', 'inherit'],
      });
      selection = json(output);
      requireThat(selection && (selection.number === 0 || selection.number === Number(c.issue)),
        'Delivery selector must return the reserved issue number or zero', EXIT.unavailable);
    }
    writeJson(file, selection);
  }
  emit({ child, file, selected: selection.number !== 0, integrated: c.config.deliverIntegrated, correction: false });
}

const afterJournal = c => join(c.runState, 'lane-after-effects.json');
const ownsAfterHold = (c, hold) => hold?.runId === c.runId && (hold.dag === c.dag || hold.dag === undefined);
const afterIdentity = c => ({ version: 1, dag: c.dag, runId: c.runId, issue: c.issue });
const sameAfterJournal = (c, value) => value && sameReservation(value, afterIdentity(c));

// Serialize check, update and release with reservation and cleanup on the
// lane-state lock. Dagu has no owner-checked filesystem compare-and-delete.
function withAfter(c, action) {
  requireThat(sharedDeliveryDag(c.dag), 'Lane after phase requires shared delivery');
  directory(c.state);
  return locked(c.state, () => action(reservedRun(c)), true);
}

function startLaneAfter(c) {
  requireThat(!cliCorrection(c), 'CLI correction cannot run the lane after phase');
  const path = afterHold(c);
  const commit = c.values.commit ?? '';
  requireThat(!commit || oid.test(commit), 'Invalid landed commit for lane after phase');
  const prior = readJson(path);
  requireThat(!prior || (ownsAfterHold(c, prior) && prior.commit === commit),
    'Lane after phase already has a different owner or landing', EXIT.unavailable);
  if (prior) return;
  if (c.config.env.EXPERIMENT_CLASSIFIER) requireReservedUpgrade(c, true);
  directory(dirname(path), { create: true });
  writeJson(path, { runId: c.runId, dag: c.dag, commit });
}

function recordAfterEffect(c, status) {
  requireThat(ownsAfterHold(c, readJson(afterHold(c))), 'Run no longer owns the lane after phase', EXIT.unavailable);
  const path = afterJournal(c);
  const prior = readJson(path);
  requireThat(!prior || (sameAfterJournal(c, prior) && ['no-write', 'possible-write'].includes(prior.status)),
    'Invalid lane after effect journal', EXIT.unavailable);
  // A preparation retry must never erase an intent, even when its writer
  // was interrupted before receiving the result of an external call.
  if (prior?.status === 'possible-write') return;
  writeJson(path, { ...afterIdentity(c), status });
}

// Only the root exit handler acts on cancellation, after Dagu stopped its
// steps and we removed the checkout. Unknown evidence keeps the hold.
function reconcileStoppedAfter(c) {
  const path = afterHold(c);
  const hold = readJson(path);
  if (!ownsAfterHold(c, hold)) return false;
  if (hold.dag !== c.dag || hold.commit !== '') return true;
  let evidence;
  try { evidence = readJson(afterJournal(c)); }
  catch { return true; }
  if (!sameAfterJournal(c, evidence) || evidence.status !== 'no-write') return true;
  rmSync(path);
  return false;
}

function finishLaneAfter(c) {
  const path = afterHold(c);
  if (ownsAfterHold(c, readJson(path))) rmSync(path);
}

export function commentOnce(c, kind, body, previousBody = undefined) {
  const marker = `<!-- workflow-kit:${c.dag}:${c.runId}:${kind} -->`;
  const expected = `${body}\n\n${marker}`;
  const user = json(gh(c, ['api', 'user']));
  requireThat(text(user?.login), 'Could not identify the comment author', EXIT.transient);
  const pages = json(gh(c, ['api', '--paginate', '--slurp', `repos/${c.config.repo}/issues/${c.issue}/comments?per_page=100`]));
  requireThat(Array.isArray(pages) && pages.length > 0 && pages.every(Array.isArray), 'Invalid issue comments response', EXIT.transient);
  const matches = pages.flat().filter(item => item?.user?.login === user.login && typeof item.body === 'string' && item.body.endsWith(marker));
  requireThat(matches.length <= 1 && (!matches.length || matches[0].body === expected ||
    (previousBody !== undefined && matches[0].body === `${previousBody}\n\n${marker}`)), 'An existing run comment differs', EXIT.transient);
  if (!matches.length) gh(c, ['issue', 'comment', c.issue, '--repo', c.config.repo, '--body-file', '-'], { input: expected, stdio: ['pipe', 'pipe', 'inherit'] });
}

// Journal landed work before publishing either manual setup or verification.
function withPostLand(c, initial, reconcile, publish) {
  const queue = c.queue ?? postLandQueue();
  directory(queue, { create: true });
  const path = postLandPath(c, queue);
  return locked(`${path}.lock`, () => {
    let stop = postLandHold(c);
    if (reconcile && !postLandPending(stop)) return;
    const sameRun = stop?.dag === c.dag && stop?.runId === c.runId;
    const save = () => writeJson(path, stop);
    if (initial && !sameRun && stop?.pendingCycle === undefined) {
      // Journal the landing before GitHub I/O. Even a new delivery after a
      // reopen must retain its guard if the lifecycle reply is lost.
      const previous = stop && !stop.closed ? stop : undefined;
      if (previous && previous.cycle === undefined) previous.legacyMtime ??= lstat(path)?.mtimeMs;
      stop = { repo: c.config.repo.toLowerCase(), lane: c.config.name, dag: c.dag, runId: c.runId,
        issue: String(c.issue), root: c.config.root, pendingCycle: Date.now(), previous, ...initial };
      save();
    }
    if (!stop || stop.closed) return false;
    const url = issueUrl(c);
    const pending = error => console.error(`workflow-kit: post-land publication pending for ${url}: ${error.message}`);
    let cycle;
    try { cycle = postLandCycle(c); }
    catch (error) {
      if (stop.pendingCycle === undefined) throw error;
      // The durable guard is enough to hand publication to reconciliation.
      pending(error);
      return;
    }
    const active = inPostLandCycle(c, stop, cycle);
    if (stop.pendingCycle !== undefined) {
      // Keep the earlier receipt if it still owns this cycle. Otherwise anchor
      // the new guard, or retire it if the owner already closed/reopened.
      if (stop.previous && inPostLandCycle(c, stop.previous, cycle)) stop = stop.previous;
      else {
        stop.cycle = cycle.id;
        delete stop.pendingCycle;
        delete stop.previous;
        if (!active) stop.closed = true;
      }
      save();
      if (stop.closed) return false;
    } else if (!active) {
      // An old close or sweep cannot revive a handoff in a reopened issue.
      stop.closed = true;
      save();
      return false;
    }
    requireThat(stop.lane === c.config.name, 'Conflicting post-land owner', EXIT.transient);
    return publish(stop, save, cycle);
  });
}

export function finishPostLand(c, initial = undefined, { reconcile = false } = {}) {
  const queue = c.queue ?? postLandQueue();
  const url = issueUrl(c);
  return withPostLand(c, initial, reconcile, (stop, save) => {
    if (stop.kind === 'rca-verification') return;
    requireThat(!initial || stop.commit === initial.commit, 'Conflicting manual post-land handoff', EXIT.transient);
    if (!postLandPending(stop)) return;
    const pending = error => console.error(`workflow-kit: manual post-land publication pending for ${url}: ${error.message}`);
    const instructions = 'The issue owner should record the observed verification result and a link to evidence (or a non-sensitive evidence summary) on the issue, then close it.';
    const body = `${stop.summary}\n\n## ${postLandHostSetupHeading}\n\nPending manual follow-up (not run by Delivery):\n\n${stop.setup}\n\n${instructions}`;
    const identity = `manual-post-land:${url.toLowerCase()}:${stop.commit}${stop.cycle ? `:${stop.cycle}` : ''}`;
    const cycleTag = stop.cycle ? `, reopen ${createHash('sha256').update(stop.cycle).digest('hex').slice(0, 12)}` : '';
    try {
      if (!stop.notice) {
        stop.notice = recoveryStatusNotice({ queue, config: c.config, identity }, 'landed',
          `Owner follow-up for ${url}\n\nApproval: none. This notice grants no new authority to modify hosts or GitHub. ` +
          `Delivery of this notice is not acceptance of the handoff.\n\n${body}`,
          { subject: identity, title: `Manual post-land setup: ${c.config.repo} #${c.issue} (${stop.commit.slice(0, 12)}${cycleTag})`,
            receiptLabel: 'Manual post-land informational receipt', recipientReceipt: true });
        stop.noticeDone = true;
        save();
      }
      if (!stop.commentDone && inPostLandCycle(c, stop, postLandCycle(c))) {
        const receipt = `Notice delivered to [T3 thread](${stop.notice.link}). Delivery confirms receipt only; ` +
          'owner acceptance and setup verification are not confirmed.';
        // Read back a legacy comment whose reply was lost, but never send it.
        const previous = stop.cycle === undefined ? `${body} Keep \`blocked\` in place until closure; do not remove unrelated holds.` : undefined;
        commentOnce({ ...c, dag: stop.dag, runId: stop.runId }, stop.kind, `${body}\n\n${receipt}`, previous);
        stop.commentDone = true;
        save();
      }
    } catch (error) { pending(error); }
  });
}

// Dispatch also collects notices on workers, whose landed records are not
// visible to the authority. Retry publication on the owning host.
export function reconcileWorkerPostLand() {
  const queue = postLandQueue();
  if (!directory(queue, { missing: true })) return;
  for (const name of readdirSync(queue).filter(name => postLandRecordName.test(name))) {
    try {
      const path = join(queue, name);
      const stop = readJson(path);
      if (!postLandPending(stop) || !stop.root) continue;
      const { issue, dag, runId, repo, lane, root } = stop;
      const c = { config: { name: lane, repo, root }, issue, dag, runId, queue };
      requireThat(postLandPath(c) === path && postLandHold(c), 'Invalid worker post-land record', EXIT.transient);
      finishPostLand(c, undefined, { reconcile: true });
    } catch (error) { console.error(`workflow-kit worker post-land: ${error.message}`); }
  }
}

export function issueClose(c, state = issueView(c, 'state')?.state) {
  requireThat(['OPEN', 'CLOSED'].includes(state), 'Invalid issue state', EXIT.transient);
  if (state === 'OPEN') gh(c, ['issue', 'close', c.issue, '--repo', c.config.repo]);
}

export const issueBodyDigest = body => createHash('sha256').update(body).digest('hex');

export function deliveryIssueState(c, summary, digest, changed, saveChanged) {
  if (!changed) {
    const live = issueView(c, 'state,body');
    requireThat(['OPEN', 'CLOSED'].includes(live?.state) && typeof live.body === 'string',
      'Could not read the live issue body and state', EXIT.transient);
    if (live.state === 'CLOSED' || issueBodyDigest(live.body) === digest) return live.state;
    // Remember the observed edit before posting: a retry after an ambiguous
    // comment response must not close the issue, even if the edit was reverted.
    saveChanged();
  }
  commentOnce(c, 'delivered', `${summary}\n\nThe issue body changed during the run. Delivery did not close the issue; a fresh run can review the updated acceptance criteria.`);
}

export function notifyRun(c, kind, message, options = {}) {
  const { purpose } = options;
  let { required = false, stateFile, untrackedStartFile } = options;
  const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url));
  const issue = c.issue || 'unknown';
  const title = `${c.config.name} ${kind}${c.issue ? ` (#${c.issue})` : ''}`;
  const args = ['notify', '--required', '--project', c.config.root, '--title', title];
  if (purpose === 'experiment-decision') {
    const runDir = join(c.state, 'runs', c.runId);
    stateFile ??= join(runDir, 't3-experiment-decision');
    untrackedStartFile ??= join(runDir, 't3-experiment-decision-untracked');
  }
  if (purpose) args.push('--purpose', purpose);
  if (stateFile) args.push('--state-file', stateFile);
  if (untrackedStartFile) args.push('--untracked-start-file', untrackedStartFile);
  if (c.config.laneFile) args.push('--lane', c.config.laneFile);
  args.push('--repo', c.config.repo, '--dag', c.dag, '--run-id', c.runId, '--issue', issue);
  let status;
  let failure;
  try {
    ({ status } = run(process.execPath, [cli, ...args], { input: message, stdio: ['pipe', 'pipe', 'inherit'] }));
    if (status === 0) return true;
    failure = `notify exited ${status}`;
  } catch (error) {
    failure = error.message;
  }
  const diagnostic = `notification FAILED (${kind}, ${c.dag} run ${c.runId}, #${issue}): ${failure}`;
  if (required) throw new KitError(status === EXIT.usage ? EXIT.usage : EXIT.transient, diagnostic);
  console.error(`workflow-kit: ${diagnostic}`);
  return false;
}

export function pruneRun(c) {
  try { prune([c.state, c.dag, c.runId]); }
  catch (error) { console.error(`workflow-kit prune (best effort): ${error.message}`); }
}

// Run while the shared reservation is held, before creating a new checkout.
function resumeActivation(c) {
  if (cliCorrection(c) || !c.config.deliverIntegrated) return emit({ next: 'deliver' });
  const result = hook({ ...c, path: c.config.root }, 'deliver', { phase: 'resume-activation', required: true, liveStderr: true });
  if (result.status !== EXIT.pass) {
    process.stderr.write(result.log);
    throw new KitError(result.status, 'Could not resume lane activation');
  }
  const receipt = json(result.output);
  requireThat(receipt?.next === 'deliver' || (receipt?.next === 'done' && oid.test(receipt.commit)),
    'Invalid resume-activation receipt', EXIT.unavailable);
  emit({ next: receipt.next });
}

export function closeDraft(c) {
  if (!c.config.deliverIntegrated || !['pr-started', 'pr-push-pending'].some(name => lstat(join(c.runState, name)))) return;
  return withRun(c, r => {
    const result = hook(r, 'deliver', { phase: 'remote-cleanup', required: true });
    process.stderr.write(result.log);
    requireThat(result.status === EXIT.pass, 'Could not close the unfinished delivery PR', result.status);
    // Keep the hook journals intact until it has confirmed cleanup, including
    // after an ambiguous GitHub response. A later handler can then no-op.
    for (const name of ['pr-started', 'pr-push-pending']) rmSync(join(r.runState, name), { force: true });
  });
}

export function delivery(args) {
  const c = context(args, 'delivery', registeredLaneFile);
  switch (c.step) {
    case 'select': return selectRun(c);
    case 'prune': return pruneRun(c);
    case 'reserve': return reserve(c, !c.values['no-clean-stop']);
    case 'resume-activation': return withRun(c, resumeActivation);
    case 'close-draft': return closeDraft(c);
    case 'refresh-primary': {
      if (cliCorrection(c)) return;
      const path = join(c.config.lanePath, 'refresh-primary.sh');
      if (!lstat(path)) return;
      requireThat(oid.test(c.values.commit), 'Refresh requires a confirmed landed commit');
      const result = run('bash', [path, c.config.root, c.values.commit], {
        cwd: c.config.root, env: gitEnv(), stdio: 'inherit',
      });
      if (result.status !== EXIT.pass) console.error('Warning: primary checkout refresh failed');
      return;
    }
    case 'pin-checkout': return withRun(c, pinCheckout);
    case 'prepare': return withRun(c, prepareRun);
    case 'selection': return withRun(c, deliverySelection);
    case 'start-lane-after': return withAfter(c, startLaneAfter);
    case 'record-after-preparation': return withAfter(c, r => recordAfterEffect(r, 'no-write'));
    case 'record-after-write-intent': return withAfter(c, r => recordAfterEffect(r, 'possible-write'));
    case 'finish-lane-after': return withAfter(c, finishLaneAfter);
    case 'before-implement': return withRun(c, r => {
      if (cliCorrection(r)) return;
      const file = join(r.runState, 'selection.json');
      const result = hook(r, 'before-implement', { phase: 'before-implement', liveStderr: true,
        env: { SELECTION_FILE: file, SELECTION_JSON: readFile(file) } });
      process.stderr.write(result.log ?? '');
      requireThat(result.status === EXIT.pass, 'before-implement hook failed; no attempt charged',
        result.status === EXIT.transient ? EXIT.transient : EXIT.unavailable);
    });
    case 'cleanup': return cleanup(c);
    case 'cleanup-stopped': {
      requireThat(sharedDeliveryDag(c.dag), 'Stopped reconciliation requires shared delivery');
      const issue = cleanup(c, true);
      return emit({ held: issue ?? '' });
    }
    case 'close': return withRun(c, r => {
      requireThat(!cliCorrection(r), 'CLI correction cannot close the issue');
      const ledger = readJson(join(r.runState, 'attempt-ledger.json'));
      const commit = ledger?.result?.commit;
      requireThat(ledger?.result?.outcome === 'pass' && oid.test(commit) && (!r.values.commit || r.values.commit === commit), 'No confirmed delivery to close');
      const issue = readJson(join(r.runState, 'issue.json'));
      requireThat(typeof issue?.body === 'string', 'Missing or invalid prepared issue body', EXIT.transient);
      const setup = postLandHostSetup(issue.body);
      const verifiedAt = ledger.result.verified_at;
      requireThat(verifiedAt === undefined || oid.test(verifiedAt), 'Invalid verified base');
      const runLabel = sharedDeliveryDag(r.dag) ? `Dagu ${r.dag} run ${r.runId} (lane: ${r.config.name})` : `Dagu run ${r.runId}`;
      const summary = verifiedAt
        ? `Already delivered to ${r.config.base} at ${commit}. Independent QA confirmed the acceptance criteria on ${verifiedAt} (${runLabel}); no new change was needed.`
        : `Delivered to ${r.config.base} at ${commit} via ${runLabel}.`;
      const digest = issueBodyDigest(issue.body);
      const changed = join(r.runState, 'issue-body-changed.json');
      const state = deliveryIssueState(r, summary, digest, readJson(changed) === true, () => writeJson(changed, true));
      if (!state) return;
      const scheduled = recordScheduledLanding(r, { commit, setup, summary, verifiedAt, issueBodyDigest: digest,
        comparisonBase: ledger.result.comparison_base });
      // A fresh already-delivered result can settle an issue the scheduled
      // observer left open. For a forwarded record, dispatch applies the
      // authority's hold until scheduled verification has finished.
      const reviewedScheduledLanding = verifiedAt && scheduled?.commit === commit && scheduled.runId !== r.runId &&
        ((scheduled.done && scheduled.bodyChanged) || (scheduled.forwarded && scheduled.issueBodyDigest));
      if (scheduled && !reviewedScheduledLanding) {
        if (scheduled.workerRequest && scheduledPending(scheduled)) forwardScheduled(scheduledPath(r.config.repo, r.issue));
        return;
      }
      if (setup) return finishPostLand(r, { commit, setup, summary, kind: 'delivered' });
      const hold = postLandHold(r);
      if (hold?.commit === commit && activePostLand(r, hold)) return finishPostLand(r);
      // Close before commenting so a failed close can recheck the body on
      // retry without leaving both kinds of landing comment.
      issueClose(r, state);
      commentOnce(r, 'delivered', summary);
    });
    default: throw new KitError(EXIT.usage, 'Unknown delivery operation');
  }
}
