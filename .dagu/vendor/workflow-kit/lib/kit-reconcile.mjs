import { randomUUID } from 'node:crypto';
import { readdirSync, realpathSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { isDeepStrictEqual, parseEnv } from 'node:util';
import { git, prefix } from './distribution.mjs';
import { gh } from './delivery.mjs';
import { kitUpgradeDir, upgradeAdmission, upgradeLabel } from './kit-admission.mjs';
import { emit, json, loadLane, oid, readJson, writeJson } from './lane.mjs';
import { checked, directory, EXIT, KitError, locked, options, pin, requireThat } from './runtime.mjs';
import { fetchOpenIssuePages, openIssueCensus } from './select.mjs';
import { vendorEngineRelease } from './vendor-engine.mjs';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const priorities = ['Urgent', 'High', 'Medium', 'Low'];
const bootstrap = 'Blocked reason: `kit-bootstrap`';
const marker = intent => `Workflow-kit request: ${intent.id}`;
const version = value => typeof value === 'string' && /^a4s@/.test(value) && pin.test(value);
const commit = value => typeof value === 'string' && oid.test(value);
const number = value => Number.isSafeInteger(value) && value > 0;
const login = value => typeof value === 'string' && /^[\w-]+(?:\[bot\])?$/.test(value);
const grantFor = ({ publication, version }) => ({ publication, version });
const assert = (ok, message) => requireThat(ok, message, EXIT.transient);
const status = (status, issue = undefined) => ({ status, issue });

function draft(intent) {
  return `## Goal\nUpdate the lane's vendored workflow-kit to \`${intent.version}\`.\n\n` +
    '## Acceptance criteria\n' +
    `- [ ] Install the exact verified worker-staged workflow-kit. Expected: \`KIT_VERSION\` and the vendored \`VERSION\` both record \`${intent.version}\`.\n` +
    '- [ ] Verify the installed distribution through the lane gate. Expected: the pin, checksums and any ordered lane patches agree.\n\n' +
    `## Edge cases\n- Capability change: none\nWorkflow-kit publication: ${intent.publication}\n${marker(intent)}\n\n` +
    '## Out of scope\nChanging lane-owned DAGs, roles, hooks or unrelated settings.\n\n## Blocked by\nNone at creation; retain native links added by the lane.';
}

function verifyPublication(dir, requestId) {
  const source = join(dir, 'a4s.git');
  const result = readJson(join(dir, 'preparation-v1', requestId, 'ready', 'result.json'));
  assert(result?.schemaVersion === 1 && result.requestId === requestId && result.selector === 'stable' &&
    result.freshness === 'confirmed' && commit(result.publication) && commit(result.sourceCommit) &&
    result.version === `a4s@${result.sourceCommit}`, 'Missing confirmed stable preparation result');
  directory(source);
  assert(git(source, ['rev-parse', '--absolute-git-dir']).trim() === source &&
    git(source, ['rev-parse', '--is-bare-repository']).trim() === 'true' &&
    git(source, ['rev-parse', '--verify', `refs/workflow-kit/publications/${result.publication}`]).trim() === result.publication &&
    git(source, ['log', '--first-parent', '-1', '--format=%H', 'refs/workflow-kit/main', '--', `${prefix}stable.json`]).trim() === result.publication,
  'Prepared publication is not the currently staged stable release');
  const release = { source, ...grantFor(result) };
  const verified = vendorEngineRelease(release);
  assert(verified.digest === result.distributionSha256 && isDeepStrictEqual(verified.compatibility, result.compatibility),
    'Prepared result disagrees with the staged publication');
  return release;
}

function installedTool(config, name) {
  const path = config.env[name];
  assert(typeof path === 'string' && isAbsolute(path), `Configure an installed ${name} in the trusted lane`);
  const file = realpathSync(path);
  // Tooling can be installed separately or run from the producer's trusted
  // installation. Never resolve it from the lane vendor tree or a candidate.
  for (const root of [config.root, config.lanePath]) {
    for (const base of [resolve(root), realpathSync(root)]) {
      for (const relative of ['.dagu/vendor', '.dagu/worktrees', 'vendor', 'worktrees']) {
        const excluded = join(base, relative);
        assert(file !== excluded && !file.startsWith(`${excluded}/`), 'Reconciliation tooling must be outside vendors and candidates');
      }
    }
  }
  return file;
}

function production(config, dir) {
  const repo = config.repo;
  const api = (path, ...args) => json(gh(null, ['api', '--hostname', 'github.com', path, ...args]));
  const pages = path => {
    const response = api(path, '--paginate', '--slurp');
    assert(Array.isArray(response) && response.length && response.every(Array.isArray), 'Incomplete issue history');
    return response.flat();
  };
  const issueApi = n => `repos/${repo}/issues/${n}`;
  const actor = () => api('user').login;
  return {
    base() {
      const ref = (config.base.split('/').map(encodeURIComponent)).join('/');
      const result = api(`repos/${repo}/git/ref/heads/${ref}`);
      const sha = result?.object?.sha;
      assert(result?.ref === `refs/heads/${config.base}` && result.object.type === 'commit' && commit(sha), 'Cannot verify integrated base');
      const policy = json(git(config.root, ['show', `${sha}:.dagu/kit-upgrade-policy.json`]));
      const { KIT_VERSION: installed } = parseEnv(git(config.root, ['show', `${sha}:.dagu/lane.env`]));
      assert(pin.test(installed ?? '') && config.env.KIT_VERSION === installed, 'Worker pin does not match the integrated base');
      return { sha, policy, installed };
    },
    worker(input) {
      const probe = installedTool(config, 'KIT_UPGRADE_WORKER_PROBE');
      return json(checked(probe, [], EXIT.transient, { cwd: config.root,
        stdio: ['pipe', 'pipe', 'inherit'], input: JSON.stringify(input) }));
    },
    issues: () => openIssueCensus(fetchOpenIssuePages(repo), repo),
    issue(n) {
      const issue = api(issueApi(n));
      assert(issue?.number === n && issue.html_url?.toLowerCase() === `https://github.com/${repo}/issues/${n}` &&
        ['open', 'closed'].includes(issue.state) && !issue.pull_request && login(issue.user?.login), 'Unverifiable retained issue');
      return { state: issue.state, actor: issue.user.login, body: issue.body };
    },
    hold(n) {
      const events = pages(`${issueApi(n)}/events?per_page=100`).filter(event =>
        ['labeled', 'unlabeled'].includes(event?.event) && event.label?.name?.toLowerCase() === 'blocked');
      const comments = pages(`${issueApi(n)}/comments?per_page=100`).filter(comment =>
        /blocked reason:/i.test(comment?.body ?? ''));
      return { events, comments };
    },
    actor,
    planner() {
      const helper = installedTool(config, 'KIT_UPGRADE_PLANNING_HELPER');
      return (intent, priority, check) => checked(process.execPath, [helper, ...(check ? ['--check'] : []), '--repo', repo,
        '--priority', priority, '--title', `Update workflow-kit to ${intent.version}`,
        '--label', upgradeLabel, '--body-file', '-'], EXIT.transient,
      { cwd: config.root, stdio: ['pipe', 'pipe', 'inherit'], input: draft(intent) });
    },
    release: n => gh(null, ['issue', 'edit', `https://github.com/${repo}/issues/${n}`, '--remove-label=blocked']),
    publication: requestId => verifyPublication(dir, requestId),
  };
}

function records(path) {
  return (directory(path, { missing: true }) ? readdirSync(path) : []).filter(name => !name.startsWith('.workflow-kit-')).map(name => {
    const value = readJson(join(path, name));
    assert(value?.schemaVersion === 1 && uuid.test(value.id ?? '') && commit(value.publication) && version(value.version) &&
      name === `${value.publication}.json` && login(value.actor) &&
      (value.issue === undefined || number(value.issue)) && (value.hold === undefined || number(value.hold)) &&
      (value.hold === undefined || value.issue !== undefined) &&
      (value.releaseClaimed === undefined || (value.releaseClaimed === true && number(value.hold))), 'Invalid retained workflow-kit intent');
    return value;
  });
}

function holds(ops, n) {
  const { events, comments } = ops.hold(n);
  assert(events.every(event => number(event.id) && login(event.actor?.login)) &&
    new Set(events.map(event => event.id)).size === events.length, 'Unverifiable blocked label events');
  return { events: [...events].sort((a, b) => a.id - b.id), comments };
}

function reserved(config) {
  return [config.state, config.experimentState].some(state => {
    const leases = join(state, 'reservations');
    return directory(leases, { missing: true }) && readdirSync(leases).length > 0;
  });
}

function activeHold(config, n) {
  return [config.state, config.experimentState].some(state => Boolean(readJson(join(state, 'rca', 'holds', `${n}.json`))));
}

const relevant = issue => issue.labels.includes(upgradeLabel) || /Workflow-kit (?:publication|request):/i.test(issue.body ?? '') ||
  /^(?:sync|update|upgrade|adopt) (?:the )?(?:vendored )?workflow-kit\b/i.test(issue.title ?? '');

// All remote effects go through explicit lane tooling. The worker witness must
// observe effective registration and state, not merely advertise its kit version.
function reconciled(config, dir, requestId, ops) {
  const release = ops.publication(requestId);
  const target = grantFor(release);
  const policyAllows = ({ policy, installed }) => policy?.schemaVersion === 1 && policy.enabled === true &&
    policy.owner === 'lane' && policy.repository === config.repo && priorities.includes(policy.priority) &&
    isDeepStrictEqual(policy.target, target) && pin.exec(installed)?.[1] !== pin.exec(target.version)?.[1];
  const proof = (base, issue = undefined) => {
    const input = { schemaVersion: 1, repo: config.repo, dag: config.name, base: base.sha, installed: base.installed,
      state: config.state, experimentState: config.experimentState, staging: dir, target, issue };
    const witness = ops.worker(input);
    return witness?.schemaVersion === 1 && isDeepStrictEqual(witness.input, JSON.parse(JSON.stringify(input))) &&
      witness.service === 'idle' && witness.suspended === false && witness.paused === false && witness.pending === false &&
      witness.retryable === false && witness.legacyManaged === false &&
      ['selection', 'explicitEntry', 'reservation', 'attempt', 'gate'].every(key => witness.capabilities?.[key] === 'frozen-v1') &&
      (issue === undefined || isDeepStrictEqual(witness.admission, release)) && !reserved(config);
  };
  const base = ops.base();
  if (!policyAllows(base) || !proof(base)) return status('ineligible');
  const authorized = (issue = undefined) => {
    const now = ops.base();
    return isDeepStrictEqual(now, base) && proof(now, issue);
  };

  const grants = join(dir, config.repo);
  const intents = join(dir, 'reconciliation-v1', config.repo);
  const retained = records(intents);
  const receipt = join(intents, `${target.publication}.json`);
  let intent = retained.find(r => r.publication === target.publication);
  const isClosed = n => ops.issue(n).state === 'closed';
  const census = () => {
    const open = ops.issues();
    assert(open.every(issue => (issue.body === null || typeof issue.body === 'string') && typeof issue.title === 'string'),
      'Missing issue body or title in census');
    const byNumber = new Set(open.map(issue => issue.number));
    const active = open.filter(relevant);
    // Grants for unlabeled but still open issues also have an owner. Never
    // replace one or infer closure from omission in the open census.
    const existing = directory(grants, { missing: true }) ? readdirSync(grants) : [];
    for (const file of existing.filter(name => !name.startsWith('.workflow-kit-'))) {
      assert(/^[1-9]\d*\.json$/.test(file) && number(Number(file.slice(0, -5))), 'Unrecognized retained worker grant');
      const n = Number(file.slice(0, -5));
      if (n !== intent?.issue && (byNumber.has(n) || !isClosed(n))) return;
    }
    for (const prior of retained) {
      if (prior.id !== intent?.id && (prior.issue === undefined || byNumber.has(prior.issue) || !isClosed(prior.issue))) return;
    }
    return active;
  };
  let open = census();
  if (!open) return status('retained-work');
  if (!intent) {
    if (open.length) return status('existing-issue');
    const actor = ops.actor();
    assert(login(actor), 'Unknown Planning actor');
    const proposal = { schemaVersion: 1, id: randomUUID(), ...target, actor };
    const plan = ops.planner();
    plan(proposal, base.policy.priority, true);
    if (!authorized() || census()?.length !== 0) return status('ineligible');
    directory(intents, { create: true });
    // Persist before calling Planning. Never issue another create for this
    // intent, even if the helper or GitHub loses the response.
    writeJson(receipt, proposal);
    intent = proposal;
    try { plan(intent, base.policy.priority, false); }
    catch (error) { if (!(error instanceof KitError)) throw error; }
    open = census();
  }
  if (!open || open.length !== 1) return status('awaiting-issue');
  const issue = open[0];
  const n = issue.number;
  const hasPlanning = issue => issue.labels.includes(upgradeLabel) &&
    priorities.some(priority => priority.toLowerCase() === issue.priority);
  const authored = body => body?.replace(/^<!-- a4s-issue-create: [0-9a-f]{64} -->\r?\n/, '');
  const matches = authored(issue.body) === draft(intent) && hasPlanning(issue) &&
    (intent.issue === undefined || intent.issue === n);
  if (!matches || !isDeepStrictEqual(grantFor(intent), target)) return status('awaiting-issue');
  const grantPath = join(grants, `${n}.json`);
  if (intent.releaseClaimed) return status(issue.labels.includes('blocked') ? 'awaiting-release' : 'released', n);
  if (ops.actor() !== intent.actor) return status('awaiting-owner', n);

  function ownedIssue() {
    const snapshot = census();
    const current = snapshot?.[0];
    if (snapshot?.length !== 1 || current.number !== n || authored(current.body) !== draft(intent) ||
        !hasPlanning(current) || current.labels.some(label => ['deferred', 'experiment'].includes(label)) || activeHold(config, n)) return;
    const detail = ops.issue(n);
    if (detail.state === 'open' && detail.actor === intent.actor && detail.body === current.body) return current;
  }
  function owned() {
    const current = ownedIssue();
    if (!current?.labels.includes('blocked') || current.body !== draft(intent)) return;
    const { events, comments } = holds(ops, n);
    const event = events[0];
    if (events.length !== 1 || event?.event !== 'labeled' || event.actor.login !== intent.actor ||
        (intent.hold !== undefined && event.id !== intent.hold) || comments.length !== 1 ||
        comments[0].body !== bootstrap || comments[0].user?.login !== intent.actor) return;
    return event.id;
  }
  const grant = readJson(grantPath);
  if (grant !== undefined && (intent.issue !== n || !isDeepStrictEqual(grant, target))) return status('foreign-grant', n);
  // New requests remain ineligible until a grant exists. Only old receipts
  // and verified bootstrap issues may use the legacy label release below.
  if (intent.hold === undefined && !issue.labels.includes('blocked')) {
    if (!authorized()) return status('ineligible', n);
    const current = ownedIssue();
    if (!current || current.labels.includes('blocked') || reserved(config)) return status('ineligible', n);
    if (grant === undefined) {
      intent = { ...intent, issue: n };
      writeJson(receipt, intent);
      directory(grants, { create: true });
      writeJson(grantPath, target);
    }
    return status(authorized(n) && isDeepStrictEqual(upgradeAdmission(dir, config.repo, n, issue.body).release, release)
      ? 'released' : 'awaiting-worker', n);
  }
  const hold = owned();
  if (!hold) return status('awaiting-hold', n);
  if (grant === undefined) {
    if (!authorized() || owned() !== hold || reserved(config) || activeHold(config, n)) return status('ineligible', n);
    // Save the exact issue/hold binding first. A crash on either side of the
    // atomic grant can then resume without altering the issue or the target.
    intent = { ...intent, issue: n, hold };
    writeJson(receipt, intent);
    directory(grants, { create: true });
    writeJson(grantPath, target);
  }
  const admitted = () => isDeepStrictEqual(upgradeAdmission(dir, config.repo, n, issue.body).release, release) &&
    isDeepStrictEqual(readJson(grantPath), target);
  if (!admitted() || !authorized(n) || owned() !== hold || !admitted() || reserved(config) || activeHold(config, n)) {
    return status('awaiting-worker', n);
  }
  // GitHub has no compare-and-set for labels. Do not replay a DELETE whose
  // outcome is unknown: a subsequent hold could be owned by someone else.
  writeJson(receipt, { ...intent, releaseClaimed: true });
  try { ops.release(n); } catch (error) { if (!(error instanceof KitError)) throw error; }
  const current = census()?.find(issue => issue.number === n);
  return status(current && !current.labels.includes('blocked') ? 'released' : 'awaiting-release', n);
}

export function kitReconcile(args) {
  const { values } = options(args, { lane: { type: 'string' }, 'request-id': { type: 'string' }, 'dry-run': { type: 'boolean' } });
  if (values['dry-run']) return emit(status('dry-run'));
  const config = loadLane(values.lane ?? '.dagu/lane.env');
  const env = /** @type {Record<string, string>} */ (config.env);
  if (env.KIT_UPGRADE_RECONCILE !== 'v1') return emit(status('disabled'));
  const requestId = values['request-id'];
  requireThat(typeof requestId === 'string' && requestId.length === 36 && uuid.test(requestId), 'Expected --request-id UUID');
  const override = env.KIT_UPGRADE_DIR;
  requireThat(env.KIT_UPGRADE_ENGINE === 'frozen-v1' && isAbsolute(override ?? '') &&
    config.repo.split('/').every(part => part !== '.' && part !== '..'), 'Expected frozen worker and absolute lane staging directory');
  config.repo = config.repo.toLowerCase();
  const dir = resolve(kitUpgradeDir(override));
  try {
    directory(dir);
    // Shared with legacy staging. The policy and witness still have to prove
    // legacy ownership ended; sharing a lock alone does not transfer it.
    emit(locked(dir, () => reconciled(config, dir, requestId, production(config, dir)), true));
  } catch (error) {
    if (!(error instanceof KitError)) throw error;
    console.error(`workflow-kit: kit reconciliation deferred: ${error.message}`);
    emit(status('unverifiable'));
  }
}
