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
    actor,
    planner() {
      const helper = installedTool(config, 'KIT_UPGRADE_PLANNING_HELPER');
      return (intent, priority, check) => checked(process.execPath, [helper, ...(check ? ['--check'] : []), '--repo', repo,
        '--priority', priority, '--title', `Update workflow-kit to ${intent.version}`,
        '--label', upgradeLabel, '--body-file', '-'], EXIT.transient,
      { cwd: config.root, stdio: ['pipe', 'pipe', 'inherit'], input: draft(intent) });
    },
    publication: requestId => verifyPublication(dir, requestId),
  };
}

function records(path) {
  return (directory(path, { missing: true }) ? readdirSync(path) : []).filter(name => !name.startsWith('.workflow-kit-')).map(name => {
    const value = readJson(join(path, name));
    assert(value?.schemaVersion === 1 && uuid.test(value.id ?? '') && commit(value.publication) && version(value.version) &&
      name === `${value.publication}.json` && login(value.actor) &&
      (value.issue === undefined || number(value.issue)), 'Invalid retained workflow-kit intent');
    return value;
  });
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
  const authored = body => body?.replace(/^<!-- a4s-issue-create: (?:v1 )?[0-9a-f]{64} -->\r?\n/, '');
  const matches = authored(issue.body) === draft(intent) && hasPlanning(issue) &&
    (intent.issue === undefined || intent.issue === n);
  if (!matches || !isDeepStrictEqual(grantFor(intent), target)) return status('awaiting-issue');
  const grantPath = join(grants, `${n}.json`);
  if (ops.actor() !== intent.actor) return status('awaiting-owner', n);

  function ownedIssue() {
    const snapshot = census();
    const current = snapshot?.[0];
    if (snapshot?.length !== 1 || current.number !== n || authored(current.body) !== draft(intent) ||
        !hasPlanning(current) || current.labels.some(label => ['blocked', 'deferred', 'experiment'].includes(label)) || activeHold(config, n)) return;
    const detail = ops.issue(n);
    if (detail.state === 'open' && detail.actor === intent.actor && detail.body === current.body) return current;
  }
  const grant = readJson(grantPath);
  if (grant !== undefined && (intent.issue !== n || !isDeepStrictEqual(grant, target))) return status('foreign-grant', n);
  if (!authorized() || !ownedIssue() || reserved(config)) return status('ineligible', n);
  // Selection verifies the staged publication against this exact grant. A
  // retry after either local write needs no GitHub mutation or label release.
  if (grant === undefined) {
    if (intent.issue !== n) writeJson(receipt, { ...intent, issue: n });
    directory(grants, { create: true });
    writeJson(grantPath, target);
  }
  return status(authorized(n) && isDeepStrictEqual(upgradeAdmission(dir, config.repo, n, issue.body).release, release)
    ? 'released' : 'awaiting-worker', n);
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
