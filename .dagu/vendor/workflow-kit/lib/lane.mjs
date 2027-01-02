import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { reportLimit } from './experiment-report.mjs';
import { atomicWrite, directory, EXIT, identifier, lstat, options, positive, repoSlug, requireThat, run, text } from './runtime.mjs';

export const oid = /^[0-9a-f]{40}$/;
export const emit = value => { console.log(JSON.stringify(value)); };
export const readFile = (path, limit) => readBytes(path, limit).toString('utf8');
export function readBytes(path, limit = 1024 * 1024) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    requireThat(stat.isFile() && stat.nlink === 1 && stat.size <= limit, 'Expected a bounded single-link regular file', EXIT.unavailable);
    const bytes = Buffer.alloc(limit + 1);
    let size = 0;
    while (size < bytes.length) {
      const n = readSync(fd, bytes, size, bytes.length - size, null);
      if (!n) break;
      size += n;
    }
    requireThat(size <= limit, 'File exceeds size limit', EXIT.unavailable);
    return bytes.subarray(0, size);
  } finally { closeSync(fd); }
}
export function json(value) {
  try { return JSON.parse(value); }
  catch { requireThat(false, 'Invalid JSON response', EXIT.transient); }
}
export const readJson = path => lstat(path) ? json(readFile(path)) : undefined;
export const writeJson = (path, value) => atomicWrite(path, `${JSON.stringify(value)}\n`);

const defaults = {
  BASE: 'main', MAX_ATTEMPTS: '3', MAX_BASE_MOVES: '5', SANDBOX_MODE: 'none', CI_REGISTRATION_TIMEOUT: '600', CI_WAIT_TIMEOUT: '1800',
  EXTRA_REQUIRED_CHECKS: '', REQUIRED_STATUS_CONTEXTS: '', REQUIRED_WORKFLOWS: '',
  ACCEPT_SKIPPED_NON_REQUIRED: 'false', RECONCILE_XCODE_CLOUD_SIMULATOR: 'false', EXPERIMENT_INLINE: 'false', CI_BEFORE_QA: 'false',
  CHECKOUT_MODE: 'standalone', IMPL_MODEL: '', QA_MODEL: '', KIT_VERSION: '', EXPERIMENT_REPAIR: 'false', EXPERIMENT_LIVE_HOST: 'false',
  EXPERIMENT_PRUNE_STATE: 'true', EXPERIMENT_MODELS_OFFLINE: 'false',
  EXPERIMENT_CONTINUE_DELIVERY: 'false', EXPERIMENT_RECOVER_AFTER: 'false', EXPERIMENT_CLI_REPAIR: 'false',
  EXPERIMENT_PROTOCOL: 'legacy', ACCEPTANCE_PLANNING: 'off', DELIVER_INTEGRATED: 'false', GATE_REUSE: 'false',
};
// dagu-worktree: the shared delivery graph creates the linked worktree with
// Dagu's git.worktree.add and the kit adopts it. Other entry points use worktree.
const checkoutModes = ['standalone', 'worktree', 'dagu-worktree'];
/** @param {string} checkout */
export const linkedWorktree = checkout => checkout === 'worktree' || checkout === 'dagu-worktree';
function deliveryLimit(key, value) {
  requireThat(positive.test(value) && Number(value) <= 10, `${key} must be an integer from 1 to 10`);
  return Number(value);
}

export function loadLane(file, overrides = {}) {
  const laneFile = resolve(file);
  const data = parseEnv(readFile(laneFile, 65536));
  /** @type {Record<string, string>} */
  const raw = { ...defaults, ...data, ...overrides };
  // Validate the lane setting even when a CLI override takes precedence.
  const configuredMax = deliveryLimit('MAX_ATTEMPTS', data.MAX_ATTEMPTS ?? defaults.MAX_ATTEMPTS);
  const max = overrides.MAX_ATTEMPTS === undefined ? configuredMax : deliveryLimit('MAX_ATTEMPTS', raw.MAX_ATTEMPTS);
  const maxBaseMoves = deliveryLimit('MAX_BASE_MOVES', raw.MAX_BASE_MOVES);
  for (const key of ['LANE_NAME', 'REPO_ROOT', 'GH_REPO']) requireThat(text(raw[key]), `lane.env requires ${key}`);
  requireThat(identifier.test(raw.LANE_NAME) && isAbsolute(raw.REPO_ROOT) && repoSlug.test(raw.GH_REPO), 'Invalid lane identity');
  const root = resolve(raw.REPO_ROOT);
  directory(root);
  const path = (value, fallback) => resolve(root, value ?? fallback);
  const integer = key => {
    requireThat(positive.test(raw[key]) && Number(raw[key]) <= 2147483647, `Invalid ${key}`);
    return Number(raw[key]);
  };
  const bool = key => {
    requireThat(['true', 'false'].includes(raw[key]), `Invalid ${key}`);
    return raw[key] === 'true';
  };
  const list = key => [...new Set(raw[key].split(/[,\n]/).map(item => item.trim()).filter(Boolean))];
  requireThat(['sbx', 'none'].includes(raw.SANDBOX_MODE), 'Invalid SANDBOX_MODE');
  requireThat(['legacy', 'split-v1'].includes(raw.EXPERIMENT_PROTOCOL), 'Invalid EXPERIMENT_PROTOCOL');
  requireThat(['off', 'hold-v1'].includes(raw.ACCEPTANCE_PLANNING), 'Invalid ACCEPTANCE_PLANNING');
  requireThat(checkoutModes.includes(raw.CHECKOUT_MODE), 'Invalid CHECKOUT_MODE');
  requireThat(raw.CHECKOUT_MODE === 'standalone' || raw.SANDBOX_MODE === 'none',
    `CHECKOUT_MODE=${raw.CHECKOUT_MODE} requires SANDBOX_MODE=none`);
  const prefix = raw.BRANCH_PREFIX ?? `${raw.LANE_NAME}/`;
  for (const ref of [raw.BASE, `${prefix}issue-1-run`]) {
    requireThat(text(ref) && !ref.startsWith('-') && run('git', ['check-ref-format', `refs/heads/${ref}`]).status === 0,
      'Invalid BASE or BRANCH_PREFIX');
  }
  const lanePath = path(raw.LANE_PATH, '.dagu');
  const state = path(raw.STATE_DIR, '.dagu/state');
  const experimentState = path(raw.EXPERIMENT_STATE_DIR, join(state, 'experiment'));
  requireThat(experimentState !== state, 'Use distinct delivery and experiment state roots for retention');
  const registrationMs = integer('CI_REGISTRATION_TIMEOUT') * 1000;
  const waitMs = integer('CI_WAIT_TIMEOUT') * 1000;
  const env = { ...raw, REPO_ROOT: root, LANE_PATH: lanePath, STATE_DIR: state, BRANCH_PREFIX: prefix };
  return { env, laneFile, name: raw.LANE_NAME, repo: raw.GH_REPO, root, lanePath, state, experimentState, prefix,
    base: raw.BASE, sandbox: raw.SANDBOX_MODE, checkout: raw.CHECKOUT_MODE, max, maxBaseMoves,
    registrationMs, waitMs, extra: [...new Set([...list('EXTRA_REQUIRED_CHECKS'), ...list('REQUIRED_STATUS_CONTEXTS')])],
    statusContexts: list('REQUIRED_STATUS_CONTEXTS'), workflows: list('REQUIRED_WORKFLOWS'),
    reconcileXcodeCloud: bool('RECONCILE_XCODE_CLOUD_SIMULATOR'),
    acceptSkipped: bool('ACCEPT_SKIPPED_NON_REQUIRED'), branchCI: bool('CI_BEFORE_QA'), inline: bool('EXPERIMENT_INLINE'), repair: bool('EXPERIMENT_REPAIR'),
    experimentLiveHost: bool('EXPERIMENT_LIVE_HOST'), experimentProtocol: raw.EXPERIMENT_PROTOCOL,
    experimentPruneState: bool('EXPERIMENT_PRUNE_STATE'), experimentModelsOffline: bool('EXPERIMENT_MODELS_OFFLINE'),
    experimentContinueDelivery: bool('EXPERIMENT_CONTINUE_DELIVERY'), experimentRecoverAfter: bool('EXPERIMENT_RECOVER_AFTER'),
    experimentCliRepair: bool('EXPERIMENT_CLI_REPAIR'),
    acceptancePlanning: raw.ACCEPTANCE_PLANNING === 'hold-v1', deliverIntegrated: bool('DELIVER_INTEGRATED'), gateReuse: bool('GATE_REUSE'),
    reportLimit: reportLimit(raw.EXPERIMENT_REPORT_MAX_BYTES) };
}

// The old DAG's single-name sweep must not see shared root runs. Keep the
// lane-wide incident ledger, cooldown and reservation lock in the same state.
export const sharedDeliveryDag = dag => dag === 'delivery' || dag === 'delivery-next';
export const lostDeliveryDirectory = c => join(c.state, 'lost-delivery', c.dag, c.runId);
export const deliveryRunDir = (state, dag, id) => join(state,
  sharedDeliveryDag(dag) ? 'delivery-runs' : dag === 'experiment' ? 'shared-runs' : 'runs', id);

// Keep one lease path per issue. A colon makes shared owners distinct from
// legacy run IDs and invisible to the legacy DAG's reservation history sweep.
const sharedOwnerPrefix = 'delivery:';
const experimentOwnerPrefix = 'experiment:';
export const reservationOwner = (dag, runId) => sharedDeliveryDag(dag) ? `${sharedOwnerPrefix}${runId}` :
  dag === 'experiment' ? `${experimentOwnerPrefix}${runId}` : runId;
export const validReservationOwner = owner => identifier.test(owner) ||
  [sharedOwnerPrefix, experimentOwnerPrefix].some(prefix => owner.startsWith(prefix) && identifier.test(owner.slice(prefix.length)));

export function context(args, mode, registeredFile) {
  const { values, positionals } = options(args, {
    ...(registeredFile ? { 'registered-lane': { type: 'string' } } : {}),
    ...(mode === 'delivery' ? { 'no-clean-stop': { type: 'boolean' } } : {}),
    lane: { type: 'string' }, 'run-id': { type: 'string' }, issue: { type: 'string' }, dag: { type: 'string' },
    'attempt-id': { type: 'string' }, artifact: { type: 'string' }, 'base-commit': { type: 'string' },
    'impl-exit-code': { type: 'string' },
    commit: { type: 'string' }, stage: { type: 'string' }, 'lane-path': { type: 'string' },
    'evaluation-exit': { type: 'string' }, 'disposition': { type: 'string' },
    'max-attempts': { type: 'string' }, 'inline-experiment': { type: 'string' },
  }, true);
  const [step] = positionals;
  requireThat(step && positionals.length === 1, `${mode} STEP [--lane FILE${registeredFile ? ' | --registered-lane NAME' : ''}] [--run-id ID] [--issue NUM]`);
  requireThat(!values['no-clean-stop'] || step === 'reserve', '--no-clean-stop is only supported for delivery reserve');
  const overrides = Object.fromEntries(Object.entries({ LANE_PATH: values['lane-path'],
    MAX_ATTEMPTS: values['max-attempts'], EXPERIMENT_INLINE: values['inline-experiment'] }).filter(([, value]) => value !== undefined));
  const name = values['registered-lane'];
  requireThat(name === undefined || (text(name) && !values.lane), 'Use either --registered-lane NAME or --lane FILE');
  const file = name === undefined ? values.lane ?? process.env.LANE_ENV ?? '.dagu/lane.env' : registeredFile(name);
  const config = loadLane(file, overrides);
  const experiment = mode === 'experiment';
  const runId = values['run-id'] ?? process.env.RUN_ID;
  const issue = values.issue ?? (step === 'select' ? process.env.REQUESTED_ISSUE : process.env.ISSUE_NUM);
  const dag = values.dag ?? (experiment ? `${config.name}-experiment` : config.name);
  requireThat((step === 'select' || text(runId)) && (!runId || identifier.test(runId)) && identifier.test(dag), 'Invalid run ID or DAG name');
  requireThat(!issue || (positive.test(issue) && Number.isSafeInteger(Number(issue))), 'Invalid issue number');
  const state = experiment ? config.experimentState : config.state;
  const shared = experiment ? (dag === 'experiment' ? dag : '') : dag;
  const runState = deliveryRunDir(state, shared, runId ?? '_');
  return { step, values, config, experiment, runId, issue: issue || undefined, dag, state, runState,
    sessions: join(state, sharedDeliveryDag(shared) ? 'delivery-pi' : shared === 'experiment' ? 'shared-pi' : 'pi', runId ?? '_'), reservation: join(runState, 'reservation.json') };
}

const qaCheckProgress = `## Independent QA checks

Keep review read-only: leave the candidate, staged evidence, refs, and issue
state unchanged. Use disposable scratch space for any extra checks and logs.

Stream real progress from stdout and stderr to Pi as the check runs, even when
saving a log. Run the pipeline directly in Bash with \`pipefail\` enabled:

\`\`\`bash
set -o pipefail
check 2>&1 | tee "$log"
\`\`\`

Here \`check\` is the command to verify and \`$log\` is a scratch log path. Return
the pipeline's status; don't let a successful log capture or a later summary
hide a failed check. Don't redirect progress only to a file, buffer it until
exit, or substitute synthetic heartbeats. If a suite is quiet, run one file or
case at a time when possible without reducing required coverage.`;

export function rolePrompt(c, role, purpose, baseAgents) {
  const invariants = readFile(fileURLToPath(new URL('./invariants.md', import.meta.url)));
  return [invariants, baseAgents, role === 'qa' ? qaCheckProgress : undefined, roleBrief(c, role, purpose)]
    .filter(section => section?.trim()).join('\n\n');
}

function roleBrief(c, role, purpose) {
  const mode = c.config.sandbox;
  const roles = join(c.config.lanePath, 'roles');
  const hasRoles = directory(roles, { missing: true });
  const specific = join(roles, `${role}.${mode}.md`);
  const fallback = join(roles, `${role}.md`);
  const brief = !hasRoles ? '' : lstat(specific) ? readFile(specific) : lstat(fallback) ? readFile(fallback) : '';
  const profile = role === 'qa' || role === 'experiment' || role.endsWith('reviewer') ? 'agent-ro' : 'agent-dev';
  const isolation = mode === 'sbx'
    ? `You are running in sbx ${profile}. Do not start a nested sandbox; review offline gate evidence instead.`
    : 'Use the checkout and session paths assigned to your role.';
  // Keep the implementer's role brief free of the generated verdict guidance.
  if (role === 'impl') return brief.replaceAll('{{ISOLATION}}', isolation);
  return `${isolation}\n\n${purpose}\n\n${brief.replaceAll('{{ISOLATION}}', isolation)}\n`;
}
