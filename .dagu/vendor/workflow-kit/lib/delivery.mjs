import { mkdirSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dagu, remoteDagu } from './dagu.mjs';
import { atomicWrite, checked, directory, EXIT, identifier, KitError, locked, lstat, positive, removeOwnedTree, requireThat, run, text, withTemporaryDaguHome, writableDirectories } from './runtime.mjs';
import { context, emit, json, oid, readFile, readJson, reservationOwner, sharedDeliveryDag, writeJson } from './lane.mjs';
import { dagsDirectory, registeredLaneFile } from './lane-registry.mjs';
import { coolingDown } from './cooldown.mjs';
import { experimentLadderHolds } from './experiment-holds.mjs';
import { findIssue } from './select.mjs';
import { kitUpgradeDir, upgradeLabel } from './kit-admission.mjs';
import { bindVendorEngine, vendorEngineRelease, verifyVendorAdmission } from './vendor-engine.mjs';
import { requestIssueHygiene } from './issue-hygiene.mjs';
import { postLandHostSetup, postLandHostSetupHeading } from './issue-shape.mjs';
import { gateDir, recordDeferredIncident } from './rca-gate.mjs';
import { recoveryStatusNotice } from './notify.mjs';
import { recordScheduledLanding, scheduledHold, scheduledPath, scheduledPending } from './scheduled.mjs';
import { forwardScheduled } from './scheduled-request.mjs';
import { createHash } from 'node:crypto';
import { prune } from './prune.mjs';
import { deliveryScratch, removeDeliveryScratch, removeRunScratch } from './delivery-scratch.mjs';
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

function skipDelivery(c) {
  const cooldown = coolingDown(c.config.state, c.issue);
  return number => {
    const scheduled = scheduledHold(c.config.repo, number);
    return scheduledPending(scheduled) || Boolean(lstat(afterHold({ ...c, issue: String(number) }))) || cooldown(number);
  };
}

function skipExperiment(c) {
  if (c.dag !== 'experiment') return coolingDown(c.state, c.issue);
  // Read the ladder before findIssue reads GitHub. A settled ladder has
  // already confirmed blocked, so a stale pre-settlement label read cannot
  // release the issue at the same instant as the authority releases its hold.
  const pending = experimentLadderHolds(c.config.name);
  const cooldown = coolingDown(c.state);
  return number => pending.has(String(number)) || cooldown(number);
}

export function selectRun(c) {
  if (c.experiment && c.config.experimentLiveHost && !c.issue) return emit({ number: 0 });
  const number = findIssue(c.config.repo, c.experiment ? 'experiment' : 'delivery', c.issue,
    c.experiment ? undefined : () => requestIssueHygiene(c.config), upgradeDir(c), upgrade => admitsEngine(c, upgrade),
    undefined, c.experiment ? skipExperiment(c) : skipDelivery(c));
  emit(number === undefined ? { number: 0 } : { number });
}

function owned(c, issue) {
  requireThat(/^[1-9][0-9]*$/.test(issue), 'Missing reserved issue');
  const name = `${c.experiment ? 'experiment' : 'issue'}-${issue}-${c.runId}`;
  const path = join(c.config.root, '.dagu', 'worktrees', name);
  const branch = `${c.config.prefix}${name}`;
  requireThat(branch !== c.config.base, 'Reserved branch would collide with the base');
  requireThat([c.state, c.config.lanePath].every(dir => dir !== path && !dir.startsWith(`${path}/`)),
    'State and trusted lane scripts must be outside the candidate checkout');
  return { issue, path, branch, checkout: c.config.checkout };
}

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
const ineligibleMessage = 'Selected issue is no longer eligible';

function selectionStopped(c) {
  return directory(c.runState, { missing: true }) && Boolean(readJson(cleanStopPath(c)));
}

function stopIneligible(c) {
  directory(c.runState, { create: true });
  writeJson(cleanStopPath(c), { issue: c.issue, step: c.step, reason: 'ineligible' });
  throw new KitError(EXIT.ineligible, ineligibleMessage);
}

function eligibleUpgrade(c, cleanStop = false) {
  if (cleanStop && selectionStopped(c)) throw new KitError(EXIT.ineligible, ineligibleMessage);
  let upgrade;
  const selected = findIssue(c.config.repo, c.experiment ? 'experiment' : 'delivery', c.issue,
    undefined, upgradeDir(c), (release, number) => {
      if (String(number) !== c.issue) return admitsEngine(c, release);
      upgrade = release;
    }, () => {
      // A worker authorization/publication problem is not GitHub ineligibility.
      throw new KitError(EXIT.transient, 'Kit upgrade admission failed; see selector hold diagnostics');
    }, c.experiment ? skipExperiment(c) : skipDelivery(c));
  if (selected !== Number(c.issue)) {
    if (cleanStop) stopIneligible(c);
    throw new KitError(EXIT.transient, ineligibleMessage);
  }
  return upgrade;
}

export function requireReservedUpgrade(c, cleanStop = false) {
  requireThat(sameUpgrade(c.upgrade, eligibleUpgrade(c, cleanStop)),
    'Kit upgrade authorization changed; start a fresh run for the new publication', EXIT.transient);
  if (c.upgrade?.engineDigest !== undefined) verifyVendorAdmission(c, c.upgrade, upgradeDir(c));
}

const leaseOwner = c => reservationOwner(c.experiment && c.dag !== 'experiment' ? '' : c.dag, c.runId);
const ownsLease = (c, path) => Boolean(lstat(path)) && readFile(path, 1024).trim() === leaseOwner(c);

export function reserve(c) {
  const r = owned(c, c.issue);
  directory(c.state, { create: true });
  locked(c.state, () => {
    // Hygiene takes the same lock when publishing a split claim. Check
    // eligibility here so it cannot publish a claim between selection and lease.
    const upgrade = eligibleUpgrade(c, true);
    directory(c.runState, { create: true });
    directory(c.sessions, { create: true });
    directory(dirname(r.path), { create: true });
    const leases = join(c.state, 'reservations');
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
    atomicWrite(lease, `${leaseOwner(c)}\n`);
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

export function cleanup(c) {
  if (!directory(c.state, { missing: true })) return;
  locked(c.state, () => {
    const r = savedReservation(c, true);
    if (!r) return;
    locked(join(c.runState, '.run.lock'), () => {
      const leases = join(c.state, 'reservations');
      directory(leases);
      const lease = join(leases, r.issue);
      // The state lock excludes new reservations until cleanup exits. Release
      // our lease first so a failed deletion leaves only run-specific state.
      if (ownsLease(c, lease)) rmSync(lease);
      directory(dirname(r.path), { missing: true });
      if (!c.experiment) removeRunScratch(c.runState);
      if (sharedDeliveryDag(c.dag) && !c.experiment || c.experiment && c.dag === 'experiment') {
        removeOwnedTree(privateLaneDagDir(c));
      }
      if (r.checkout === 'worktree') {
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
      writeJson(join(c.runState, 'cleaned.json'), true);
      rmSync(c.reservation);
    });
  }, true);
}

export function reservedRun(c) {
  directory(c.runState);
  const r = reservation(c);
  const leases = join(c.state, 'reservations');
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

function createCheckout(c, supplied) {
  const start = join(c.runState, 'checkout-started');
  requireThat(!lstat(c.path) && !lstat(start), 'Checkout already exists or preparation was interrupted; clean up before retrying', EXIT.unavailable);
  const base = c.config.base;
  if (!supplied) git(c.config.root, ['fetch', '--no-tags', 'origin', `+refs/heads/${base}:refs/remotes/origin/${base}`], EXIT.transient);
  const sha = git(c.config.root, ['rev-parse', '--verify', `${supplied ?? `refs/remotes/origin/${base}`}\u005e{commit}`]).trim();
  requireThat(oid.test(sha), 'Invalid resolved base', EXIT.unavailable);
  if (c.checkout === 'worktree') {
    requireThat(gitRun(c.config.root, ['show-ref', '--verify', '--quiet', `refs/heads/${c.branch}`]).status === 1,
      'Reserved branch already exists', EXIT.unavailable);
  }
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
  const result = prior ?? readJson(ready) ?? createCheckout(c, supplied);
  const sha = result.base_commit;
  requireThat((!supplied || supplied === sha) && directory(c.path), 'Conflicting prepare retry');
  if (prior) return emit(prior);
  writeJson(ready, result);
  if (!c.experiment) {
    const directoryPath = join(c.config.lanePath, 'hooks');
    requireThat(directory(directoryPath, { missing: true }) && lstat(join(directoryPath, 'gate-code.sh'))?.isFile(),
      'Missing required lane hook: gate-code.sh', EXIT.unavailable);
  }
  const env = { BASE_COMMIT: sha, ...(!c.experiment && { TMPDIR: deliveryScratch(c.runState, 'prepare') }) };
  try {
    for (const name of ['preflight', 'install']) {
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
  if (snapshot.state === 'CLOSED' || snapshot.labels.some(({ name }) => name === 'blocked' || name === 'deferred') ||
    snapshot.labels.some(({ name }) => name === 'experiment') !== c.experiment ||
    (c.experiment && snapshot.labels.some(({ name }) => name === upgradeLabel))) stopIneligible(c);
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
  const child = stageLaneDag(c, 'delivery');
  // A lane's delivery-before phase can run this child using the existing
  // worktree and lease. Do not enqueue a second, standalone experiment.
  if (c.config.env.EXPERIMENT_WITH_DELIVERY === 'true') {
    const dag = stageLaneDag(c, 'experiment');
    if (dag) writeJson(join(c.runState, 'experiment-child.json'), { dag });
  }
  const file = join(c.runState, 'selection.json');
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
  emit({ child, file, selected: selection.number !== 0, integrated: c.config.deliverIntegrated });
}

function startLaneAfter(c) {
  const path = afterHold(c);
  const prior = readJson(path);
  requireThat(!prior || prior.runId === c.runId, 'Lane after phase belongs to a different run', EXIT.unavailable);
  directory(dirname(path), { create: true });
  writeJson(path, { runId: c.runId });
}

function finishLaneAfter(c) {
  const path = afterHold(c);
  if (readJson(path)?.runId === c.runId) rmSync(path);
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

export function recordVerificationLanding(c, commit, summary) {
  return withPostLand(c, { commit, summary, kind: 'rca-verification' }, false, stop =>
    stop.kind === 'rca-verification' && stop.dag === c.dag && stop.runId === c.runId && stop.commit === commit);
}

// The dispatch sweep resumes manual setup publication independently of the run lease.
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
// visible to the authority's RCA sweep. Retry publication on the owning host.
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

export function issueClose(c) {
  const { state } = issueView(c, 'state');
  requireThat(['OPEN', 'CLOSED'].includes(state), 'Invalid issue state', EXIT.transient);
  if (state === 'OPEN') gh(c, ['issue', 'close', c.issue, '--repo', c.config.repo]);
}

// Confirm each half independently. In particular, do not let a GitHub outage
// suppress the notice or let a T3 outage cause the hold to be released.
export function confirmStop(stop, save, hold, notify) {
  let holdError;
  if (!stop.escalationHoldDone) {
    try { hold(); } catch (error) { holdError = error; }
    if (!holdError) {
      stop.escalationHoldDone = true;
      save();
    }
  }
  if (notify && !stop.stopNoticeDone) {
    requireThat(notify() !== false, 'Stop notice could not be confirmed', EXIT.transient);
    stop.stopNoticeDone = true;
    save();
  }
  if (holdError) throw holdError;
}

/** @param {{ purpose?: 'experiment-decision', required?: boolean, stateFile?: string, untrackedStartFile?: string, gate?: string, event?: any, attempt?: any }} [options] */
export function notifyRun(c, kind, message, rca = false, options = {}) {
  const { purpose = rca ? 'rca-recovery' : undefined } = options;
  let { required = false, stateFile, untrackedStartFile } = options;
  const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url));
  const issue = c.issue || 'unknown';
  const title = `${c.config.name} ${kind}${c.issue ? ` (#${c.issue})` : ''}`;
  const args = ['notify', '--required', '--project', c.config.root, '--title', title];
  if (rca && c.state) {
    const runDir = join(c.state, 'runs', c.runId);
    stateFile ??= c.issue ? join(c.state, `t3-thread-issue-${c.issue}`) : join(runDir, `t3-thread-${c.dag}`);
    untrackedStartFile ??= join(runDir, `t3-untracked-${c.dag}-${issue}`);
  } else if (purpose === 'experiment-decision') {
    const runDir = join(c.state, 'runs', c.runId);
    stateFile ??= join(runDir, 't3-experiment-decision');
    untrackedStartFile ??= join(runDir, 't3-experiment-decision-untracked');
  }
  if (purpose) args.push('--purpose', purpose);
  if (stateFile) args.push('--state-file', stateFile);
  if (untrackedStartFile) args.push('--untracked-start-file', untrackedStartFile);
  if (c.config.laneFile) args.push('--lane', c.config.laneFile);
  // RCA packets already carry their incident identity in the notice body.
  if (!rca) args.push('--repo', c.config.repo, '--dag', c.dag, '--run-id', c.runId, '--issue', issue);
  const { gate, event, attempt } = options;
  if (gate) args.push('--gate-dir', gate);
  if (event?.stop) args.push('--stop');
  for (const [flag, value] of Object.entries({ cause: event?.cause, 'cause-repo': event?.causeRepo,
    'operator-reason': event?.operatorReason, 'operator-evidence': event?.operatorEvidence,
    'attempt-record': attempt && JSON.stringify(attempt), 'retry-incident': event?.retry && JSON.stringify(event.retry) })) {
    if (value) args.push(`--${flag}`, value);
  }
  const input = rca ? `[dag-rca]\ndag: ${c.dag}\nrepo: ${c.config.repo}\nrun_id: ${c.runId}\nissue: ${c.issue ?? ''}\n${message}\nApply dag-rca.${c.issue ? ' Link any root-cause issue as a native Blocked by dependency.' : ''}\n` : message;
  let status;
  let failure;
  try {
    ({ status } = run(process.execPath, [cli, ...args], { input, stdio: ['pipe', 'pipe', 'inherit'] }));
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

export function enqueueRca(c, kind, detail, stage, releasable = false) {
  const dags = dagsDirectory();
  let failure;
  try {
    requireThat(['delivery_escalation', 'experiment_escalation', 'experiment_inconclusive', 'infrastructure'].includes(kind) &&
      [c.config.name, c.dag, c.runId].every(value => text(value) && identifier.test(value)) &&
      (!c.issue || positive.test(c.issue)), 'Invalid RCA intake parameters');
    directory(c.runState, { create: true });
    writeJson(join(c.runState, `rca-${kind}.json`), { detail, stage, releasable, issue: c.issue, dag: c.dag, runId: c.runId, at: new Date().toISOString() });
    if (!remoteDagu()) {
      const names = ['dag-rca.yaml', 'dag-rca.yml'].filter(name => lstat(join(dags, name)));
      requireThat(names.length === 1 && lstat(realpathSync(join(dags, names[0])))?.isFile(), 'dag-rca registration is missing or ambiguous');
    }
    const params = `LANE=${c.config.name} DAG=${c.dag} RUN_ID=${c.runId} ISSUE=${c.issue ?? ''} KIND=${kind}`;
    dagu(['enqueue', 'dag-rca', '--params', params]);
    return true;
  } catch (error) { failure = error.message; }

  if (remoteDagu()) {
    // Only the authority reconciles deferred incidents. Keep the caller retryable
    // and use the worker notice outbox even when the authority is offline.
    const identity = `rca-enqueue:${c.config.repo}:${c.dag}:${c.runId}:${kind}`;
    const message = `Remote dag-rca enqueue unconfirmed for ${c.config.repo} ${c.dag}/${c.runId} (${kind}): ${failure}`;
    try {
      recoveryStatusNotice({ queue: dirname(gateDir(dags)), config: c.config, identity }, 'unconfirmed', message,
        { subject: identity, title: `RCA submission unconfirmed: ${c.dag} ${c.runId}` });
    } catch (error) { console.error(`workflow-kit: could not persist RCA notice: ${error.message}`); }
    throw new KitError(EXIT.transient, message);
  }
  deferRcaOutage(c, gateDir(dags), kind, detail, stage, releasable, failure);
  // A durable handoff is sufficient for callers. The enqueue failure is logged
  // by the gate and reconciliation retries from the saved incident.
  return true;
}

export function deferRcaOutage(c, gate, kind, detail, stage, releasable, failure) {
  const event = { repo: c.config.repo.toLowerCase(), dag: c.dag, runId: c.runId, issue: c.issue ? Number(c.issue) : undefined,
    cause: 'rca.enqueue-unavailable', retry: { lane: c.config.name, kind, detail, stage, releasable, writeHandoff: true } };
  recordDeferredIncident(gate, event, failure);
}

const escalationKinds = new Map([
  ['delivery escalation', 'delivery_escalation'],
]);

export function notifyEscalation(c, kind, detail, stage = undefined, releasable = false) {
  const marker = join(c.runState, 'escalation-notified.json');
  if (readJson(marker)) return;
  const rcaKind = escalationKinds.get(kind);
  if (rcaKind && enqueueRca(c, rcaKind, detail, stage, releasable)) writeJson(marker, true);
}

export function infrastructure(c, stage = c.values.stage ?? 'unknown') {
  if (selectionStopped(c)) return true;
  const r = reservation(c, true);
  const block = r && readJson(join(c.runState, 'harness-block.json'));
  const issue = c.issue ?? r?.issue;
  const affected = { ...c, issue };
  const detail = `Stage: ${stage}\n${block ? `${block.kind}: ${block.summary}\n` : ''}Run artifacts: ${c.runState}`;
  enqueueRca(affected, 'infrastructure', detail, stage);
  return true;
}

export function pruneRun(c) {
  try { prune([c.state, c.dag, c.runId]); }
  catch (error) { console.error(`workflow-kit prune (best effort): ${error.message}`); }
}

// Run while the shared reservation is held, before creating a new checkout.
function resumeActivation(c) {
  if (!c.config.deliverIntegrated) return emit({ next: 'deliver' });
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
    case 'reserve': return reserve(c);
    case 'resume-activation': return withRun(c, resumeActivation);
    case 'close-draft': return closeDraft(c);
    case 'refresh-primary': {
      const path = join(c.config.lanePath, 'refresh-primary.sh');
      if (!lstat(path)) return;
      requireThat(oid.test(c.values.commit), 'Refresh requires a confirmed landed commit');
      const result = run('bash', [path, c.config.root, c.values.commit], {
        cwd: c.config.root, env: gitEnv(), stdio: 'inherit',
      });
      if (result.status !== EXIT.pass) console.error('Warning: primary checkout refresh failed');
      return;
    }
    case 'prepare': return withRun(c, prepareRun);
    case 'selection': return withRun(c, deliverySelection);
    case 'start-lane-after': return withRun(c, startLaneAfter);
    case 'finish-lane-after': return withRun(c, finishLaneAfter);
    case 'before-implement': return withRun(c, r => {
      const file = join(r.runState, 'selection.json');
      const result = hook(r, 'before-implement', { phase: 'before-implement', liveStderr: true,
        env: { SELECTION_FILE: file, SELECTION_JSON: readFile(file) } });
      process.stderr.write(result.log ?? '');
      requireThat(result.status === EXIT.pass, 'before-implement hook failed; no attempt charged',
        result.status === EXIT.transient ? EXIT.transient : EXIT.unavailable);
    });
    case 'cleanup': return cleanup(c);
    case 'infrastructure': infrastructure(c); return;
    case 'close': return withRun(c, r => {
      const ledger = readJson(join(r.runState, 'attempt-ledger.json'));
      const commit = ledger?.result?.commit;
      requireThat(ledger?.result?.outcome === 'pass' && oid.test(commit) && (!r.values.commit || r.values.commit === commit), 'No confirmed delivery to close');
      // Use the prepared snapshot so retries generate the same comment even if the issue was edited.
      const issue = readJson(join(r.runState, 'issue.json'));
      const setup = postLandHostSetup(issue?.body ?? '');
      const verifiedAt = ledger.result.verified_at;
      requireThat(verifiedAt === undefined || oid.test(verifiedAt), 'Invalid verified base');
      const runLabel = sharedDeliveryDag(r.dag) ? `Dagu ${r.dag} run ${r.runId} (lane: ${r.config.name})` : `Dagu run ${r.runId}`;
      const summary = verifiedAt
        ? `Already delivered to ${r.config.base} at ${commit}. Independent QA confirmed the acceptance criteria on ${verifiedAt} (${runLabel}); no new change was needed.`
        : `Delivered to ${r.config.base} at ${commit} via ${runLabel}.`;
      const scheduled = recordScheduledLanding(r, { commit, setup, summary, verifiedAt, comparisonBase: ledger.result.comparison_base });
      if (scheduled) {
        if (scheduled.workerRequest && scheduledPending(scheduled)) forwardScheduled(scheduledPath(r.config.repo, r.issue));
        return;
      }
      if (setup) return finishPostLand(r, { commit, setup, summary, kind: 'delivered' });
      const hold = postLandHold(r);
      if (hold?.commit === commit && activePostLand(r, hold)) return finishPostLand(r);
      commentOnce(r, 'delivered', summary);
      issueClose(r);
    });
    default: throw new KitError(EXIT.usage, 'Unknown delivery operation');
  }
}
