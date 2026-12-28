import { mkdirSync, realpathSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dagu, remoteDagu } from './dagu.mjs';
import { atomicWrite, checked, directory, EXIT, identifier, KitError, locked, lstat, positive, requireThat, run, text, withTemporaryDaguHome } from './runtime.mjs';
import { context, emit, json, oid, readFile, readJson, writeJson } from './lane.mjs';
import { coolingDown } from './cooldown.mjs';
import { findIssue } from './select.mjs';
import { kitUpgradeDir, upgradeLabel } from './kit-admission.mjs';
import { bindVendorEngine, vendorEngineRelease, verifyVendorAdmission } from './vendor-engine.mjs';
import { requestIssueHygiene } from './issue-hygiene.mjs';
import { postLandHostSetup, postLandHostSetupHeading } from './issue-shape.mjs';
import { gateDir, recordDeferredIncident } from './rca-gate.mjs';
import { recoveryAdmission } from './rca-admission.mjs';
import { recoveryStatusNotice } from './notify.mjs';
import { createHash } from 'node:crypto';
import { prune } from './prune.mjs';
import { deliveryScratch, removeDeliveryScratch, removeDeliveryTree, removeRunScratch, writableDirectories } from './delivery-scratch.mjs';

export function gh(c, args, overrides = {}) {
  return checked('gh', args, EXIT.transient, { env: { ...process.env, GH_PROMPT_DISABLED: '1' }, ...overrides });
}
export function issueView(c, fields = 'number,title,body,labels,state,url,comments') {
  return json(gh(c, ['issue', 'view', c.issue, '--repo', c.config.repo, '--json', fields]));
}
const issueUrl = c => `https://github.com/${c.config.repo}/issues/${c.issue}`;

const postLandQueue = () => dirname(gateDir());
export const postLandRecordName = /^post-land-[a-f0-9]{64}\.json$/;
const postLandPath = (c, queue = postLandQueue()) => join(queue, `post-land-${createHash('sha256')
  .update(`${c.config.repo.toLowerCase()}#${c.issue}`).digest('hex')}.json`);
export function postLandHold(c) {
  return c.issue ? readJson(postLandPath(c, c.queue)) : undefined;
}

export const postLandPending = stop => Boolean(stop && !stop.closed && !(stop.holdDone && stop.commentDone && stop.noticeDone));

function skipDelivery(c) {
  const cooldown = coolingDown(c.config.state, c.issue);
  return number => {
    const hold = postLandHold({ ...c, issue: number });
    // While the hold or its publication is unresolved, a missing GitHub
    // label must not send the landed issue back to implementation.
    return postLandPending(hold) || cooldown(number);
  };
}

export function selectRun(c) {
  if (c.experiment && c.config.experimentLiveHost && !c.issue) return emit({ number: 0 });
  const number = findIssue(c.config.repo, c.experiment ? 'experiment' : 'delivery', c.issue,
    c.experiment ? undefined : () => requestIssueHygiene(c.config), upgradeDir(c), upgrade => admitsEngine(c, upgrade),
    undefined, c.experiment ? undefined : skipDelivery(c));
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
    }, c.experiment ? coolingDown(c.config.state, c.issue) : skipDelivery(c));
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

export function reserve(c) {
  const r = owned(c, c.issue);
  const upgrade = eligibleUpgrade(c, true);
  directory(c.state, { create: true });
  locked(c.state, () => {
    directory(c.runState, { create: true });
    directory(c.sessions, { create: true });
    directory(dirname(r.path), { create: true });
    const leases = join(c.state, 'reservations');
    directory(leases, { create: true });
    const lease = join(leases, r.issue);
    requireThat(!lstat(lease) || readFile(lease, 1024).trim() === c.runId, 'Issue is reserved by another run', EXIT.transient);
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
    atomicWrite(lease, `${c.runId}\n`);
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
      if (lstat(lease) && readFile(lease, 1024).trim() === c.runId) rmSync(lease);
      directory(dirname(r.path), { missing: true });
      if (!c.experiment) removeRunScratch(c.runState);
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
      if (lstat(join(c.runState, 'checkout-started'))) removeDeliveryTree(r.path);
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
  requireThat(readFile(join(leases, r.issue), 1024).trim() === c.runId, 'Run lost the issue reservation', EXIT.transient);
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
    ? ['agent-exp', '--', 'bash', '-eu', '-c', 'DAGU_HOME=$(mktemp -d); export DAGU_HOME; trap \'rm -rf -- "$DAGU_HOME"\' EXIT; bash -s -- "$1"', 'bash', phase]
    : ['--noprofile', '--norc', file, phase], {
    cwd: c.path, env: hookEnv,
    input: sandbox ? script : undefined, stdio: [sandbox ? 'pipe' : 'ignore', 'pipe', liveStderr ? 'inherit' : 'pipe'],
  });
  const hookEnv = sandbox ? { PATH: process.env.PATH, HOME: process.env.HOME, WORKFLOW_PHASE: phase } : hookEnvironment(c, phase, env);
  const result = temporaryDaguHome && !sandbox ? withTemporaryDaguHome(launch, hookEnv) : launch(hookEnv);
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

export function commentOnce(c, kind, body) {
  const marker = `<!-- workflow-kit:${c.dag}:${c.runId}:${kind} -->`;
  const expected = `${body}\n\n${marker}`;
  const user = json(gh(c, ['api', 'user']));
  requireThat(text(user?.login), 'Could not identify the comment author', EXIT.transient);
  const pages = json(gh(c, ['api', '--paginate', '--slurp', `repos/${c.config.repo}/issues/${c.issue}/comments?per_page=100`]));
  requireThat(Array.isArray(pages) && pages.length > 0 && pages.every(Array.isArray), 'Invalid issue comments response', EXIT.transient);
  const matches = pages.flat().filter(item => item?.user?.login === user.login && typeof item.body === 'string' && item.body.endsWith(marker));
  requireThat(matches.length <= 1 && (!matches.length || matches[0].body === expected), 'An existing run comment differs', EXIT.transient);
  if (!matches.length) gh(c, ['issue', 'comment', c.issue, '--repo', c.config.repo, '--body-file', '-'], { input: expected, stdio: ['pipe', 'pipe', 'inherit'] });
}

// A manual handoff is completion of code delivery, not a delivery wait or RCA
// escalation. The dispatch sweep resumes the publication independently of the
// run lease/checkout, including when the T3 response was lost.
export function finishPostLand(c, initial = undefined, { reconcile = false } = {}) {
  const queue = c.queue ?? postLandQueue();
  directory(queue, { create: true });
  const path = postLandPath(c, queue);
  locked(`${path}.lock`, () => {
    let stop = readJson(path);
    // A later, explicitly reopened delivery can land a different commit. An
    // unfinished handoff still owns the issue and must not be overwritten.
    if (initial && (!stop || (stop.commit !== initial.commit && !postLandPending(stop)))) {
      stop = { repo: c.config.repo.toLowerCase(), lane: c.config.name, dag: c.dag, runId: c.runId,
        issue: String(c.issue), ...initial };
      writeJson(path, stop);
    }
    requireThat(stop?.repo === c.config.repo.toLowerCase() && stop.lane === c.config.name &&
      stop.issue === String(c.issue) && oid.test(stop.commit) && (!initial || stop.commit === initial.commit),
    'Conflicting manual post-land handoff', EXIT.transient);
    if ((!initial && stop.closed) || (reconcile && !postLandPending(stop))) return;
    const save = () => writeJson(path, stop);
    const current = () => {
      const issue = issueView(c, 'state,labels');
      requireThat(['OPEN', 'CLOSED'].includes(issue?.state) && Array.isArray(issue.labels) &&
        issue.labels.every(label => text(label?.name)), 'Invalid issue state or labels', EXIT.transient);
      return issue;
    };
    const blocked = issue => issue.labels.some(({ name }) => name.toLowerCase() === 'blocked');
    const url = issueUrl(c);
    const observeClosed = issue => {
      if (issue.state !== 'CLOSED') return false;
      if (!stop.closed) {
        stop.closed = true;
        save();
      }
      return true;
    };
    // Publication receipts are reusable, but a new completion cannot rely
    // on the earlier label readback. Persist the pending check before GitHub
    // I/O so a failed read or write cannot send this issue to implementation.
    if (!reconcile && !stop.closed && stop.holdDone) {
      stop.holdDone = false;
      save();
    }
    let issue = current();
    if (observeClosed(issue)) return;
    if (stop.closed) {
      // Explicit completion of a reopened issue can restore the hold without
      // repeating the comment or notice for this commit. A sweep cannot.
      stop.closed = false;
      stop.holdDone = false;
      save();
    }
    if (!blocked(issue)) {
      if (stop.holdDone) {
        stop.holdDone = false;
        save();
      }
      // A failed response may already have placed the idempotent hold.
      try { blockIssue(c); } catch { /* Read back below. */ }
      issue = current();
      if (observeClosed(issue)) return;
      requireThat(blocked(issue), 'Manual post-land hold could not be confirmed', EXIT.transient);
    }
    if (!stop.holdDone) {
      stop.holdDone = true;
      save();
    }
    const body = `${stop.summary}\n\n## ${postLandHostSetupHeading}\n\nPending manual follow-up (not run by Delivery):\n\n${stop.setup}\n\n` +
      'The issue owner should record the observed verification result and a link to evidence (or a non-sensitive evidence summary) on the issue, then close it. ' +
      'Keep `blocked` in place until closure; do not remove unrelated holds.';
    const publish = (field, action) => {
      if (stop[field]) return;
      try {
        if (action() === false) return;
        stop[field] = true;
        save();
      } catch (error) {
        console.error(`workflow-kit: manual post-land ${field === 'commentDone' ? 'comment' : 'notice'} pending for ${url}: ${error.message}`);
      }
    };
    publish('commentDone', () => commentOnce({ ...c, dag: stop.dag, runId: stop.runId }, stop.kind, body));
    // Recheck for an owner who completed the work while the comment was being
    // published. Never reopen an issue or send a new notice for closed work.
    publish('noticeDone', () => {
      if (observeClosed(current())) return false;
      const identity = `manual-post-land:${url.toLowerCase()}:${stop.commit}`;
      recoveryStatusNotice({ queue, config: c.config, identity }, 'landed',
        `Owner follow-up for ${url}\n\nApproval: none. This notice grants no new authority to modify hosts or GitHub.\n\n${body}`,
        { subject: identity, title: `Manual post-land setup: ${c.config.repo} #${c.issue} (${stop.commit.slice(0, 12)})`,
          receiptLabel: 'Manual post-land informational receipt' });
    });
  });
}

export function issueClose(c) {
  const { state } = issueView(c, 'state');
  requireThat(['OPEN', 'CLOSED'].includes(state), 'Invalid issue state', EXIT.transient);
  if (state === 'OPEN') gh(c, ['issue', 'close', c.issue, '--repo', c.config.repo]);
}
export const blockIssue = c => gh(c, ['issue', 'edit', c.issue, '--repo', c.config.repo, '--add-label', 'blocked']);

export function holdIssueForRca(c) {
  const ownership = join(c.runState, 'escalation-hold.json');
  // Record ownership before adding the label so a retry keeps the original decision.
  if (readJson(ownership) === undefined) {
    const { labels } = issueView(c, 'labels');
    requireThat(Array.isArray(labels) && labels.every(label => text(label?.name)), 'Invalid label read-back', EXIT.transient);
    writeJson(ownership, !labels.some(label => label.name.toLowerCase() === 'blocked'));
  }
  blockIssue(c);
  return readJson(ownership) === true;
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

export function planningStop(c, path, initial = undefined) {
  locked(`${path}.lock`, () => {
    const stop = readJson(path) ?? initial;
    if (!stop || stop.done) return;
    const save = () => writeJson(path, stop);
    save();
    const gate = gateDir();
    const event = { repo: c.config.repo.toLowerCase(), issue: Number(c.issue), cause: 'delivery.acceptance-planning', stop: true };
    const reason = 'Clarify the acceptance criteria before releasing the hold';
    const identity = [c.config.name, c.dag, c.runId, c.issue, 'delivery_escalation'].join(':');
    const proof = recoveryAdmission({ queue: dirname(gate), identity });
    let closed = stop.closed;
    confirmStop(stop, save, () => {
      const issue = issueView(c, 'state,labels');
      requireThat(['OPEN', 'CLOSED'].includes(issue?.state) && Array.isArray(issue.labels) &&
        issue.labels.every(label => text(label?.name)), 'Invalid issue state or labels', EXIT.transient);
      closed = stop.closed = issue.state === 'CLOSED';
      if (!closed && !issue.labels.some(label => label.name.toLowerCase() === 'blocked')) blockIssue(c);
    }, proof && (() => notifyRun(c, 'Delivery planning decision required',
      `Summary: ${stop.summary}\n${reason}.\n\n${proof.summary}`, true, { required: true, gate, event,
        stateFile: `${path}.thread`, untrackedStartFile: `${path}.start-attempted`,
        attempt: { cause: { evidence: stop.summary }, change: 'Held delivery before implementation', replay: reason } })));
    if (!stop.stopNoticeDone && !closed) return;
    if (!closed) commentOnce(c, 'blocked', `Delivery held before implementation: ${stop.summary}\n\n${reason}. Dagu run ${c.runId}.`);
    stop.done = true;
    save();
  });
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
  const dags = process.env.DAGU_DAGS_DIR || join(process.env.DAGU_HOME || join(process.env.HOME ?? '', '.dagu'), 'dags');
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
  ['experiment escalation', 'experiment_escalation'],
  ['experiment inconclusive', 'experiment_inconclusive'],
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
  if (r && readJson(join(c.runState, 'ci-deadline-alert.json'))) return true;
  const ci = r && stage === 'CI deadline (124)' && readJson(join(c.runState, 'pr-ci.json'));
  const remote = ci?.pr ? `PR: https://github.com/${c.config.repo}/pull/${ci.pr} (${ci.head})\nConfirm remote merge state before recovery.\n` : '';
  const detail = `Stage: ${stage}\n${remote}${block ? `${block.kind}: ${block.summary}\n` : ''}Run artifacts: ${c.runState}`;
  enqueueRca(affected, 'infrastructure', detail, stage);
  return true;
}

export function pruneRun(c) {
  try { prune([c.state, c.dag, c.runId]); }
  catch (error) { console.error(`workflow-kit prune (best effort): ${error.message}`); }
}

export function delivery(args) {
  const c = context(args, 'delivery');
  switch (c.step) {
    case 'select': return selectRun(c);
    case 'prune': return pruneRun(c);
    case 'reserve': return reserve(c);
    case 'prepare': return withRun(c, prepareRun);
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
      const summary = verifiedAt
        ? `Already delivered to ${r.config.base} at ${commit}. Independent QA confirmed the acceptance criteria on ${verifiedAt} (Dagu run ${r.runId}); no new change was needed.`
        : `Delivered to ${r.config.base} at ${commit} via Dagu run ${r.runId}.`;
      if (setup) return finishPostLand(r, { commit, setup, summary, kind: 'delivered' });
      const hold = postLandHold(r);
      if (hold && !hold.closed && hold.commit === commit) return finishPostLand(r);
      commentOnce(r, 'delivered', summary);
      issueClose(r);
    });
    case 'escalate': return withRun(c, r => {
      const ledger = readJson(join(r.runState, 'attempt-ledger.json'));
      requireThat(['blocked', 'exhausted'].includes(ledger?.result?.outcome), 'No terminal rejection to escalate');
      if (ledger.result.outcome === 'blocked' && ledger.result.stage === 'acceptance_planning') {
        // Clarification belongs to the issue owner. This is not an RCA-releasable
        // hold, and delivery must not rewrite the issue to resolve it.
        const queue = dirname(gateDir());
        directory(queue, { create: true });
        const key = createHash('sha256').update(`${r.config.repo}:${r.dag}:${r.runId}:${r.issue}`).digest('hex');
        planningStop(r, join(queue, `planning-stop-${key}.json`), { lane: r.config.name, dag: r.dag,
          runId: r.runId, issue: r.issue, summary: ledger.summary });
        return;
      }
      const block = ledger.result.outcome === 'blocked' && readJson(join(r.runState, 'harness-block.json'));
      const detail = block ? `${block.step}: ${block.summary}\n\nDagu run ${r.runId}.` :
        `Delivery exhausted ${ledger.count} implementation attempts at stage ${ledger.result.stage} (Dagu run ${r.runId}).\n\n` +
        `${ledger.summary ?? 'The most recent rejection is recorded in the run artifacts.'}\n\nFull diagnostics are retained privately in the run artifacts.`;
      const releasable = holdIssueForRca(r);
      commentOnce(r, ledger.result.outcome, detail);
      notifyEscalation(r, 'delivery escalation', `${detail}\nRun artifacts: ${r.runState}`,
        block?.step ?? ledger.result.stage, releasable);
    });
    default: throw new KitError(EXIT.usage, 'Unknown delivery operation');
  }
}
