import { resolve } from 'node:path';
import { coolingDown } from './cooldown.mjs';
import { checked, EXIT, options, positive, repoSlug, requireThat, text } from './runtime.mjs';
import { issueShapeErrors } from './issue-shape.mjs';
import { activePostLand } from './post-land.mjs';
import { prerequisiteProblem } from './prerequisites.mjs';
import { kitUpgradeDir, upgradeAdmission, upgradeLabel } from './kit-admission.mjs';

export const POLICY_VERSION = 1;
// Advertised separately so older pins stay identifiable under their original hold.
export const URGENT_PRECEDENCE_VERSION = 1;
export const ineligibleMessage = detail => `Selected issue is no longer eligible${detail ? `: ${detail}` : ''}`;
const query = includeBody => `query($owner: String!, $repo: String!, $endCursor: String) {
  repository(owner: $owner, name: $repo) {
    nameWithOwner
    issues(first: 100, states: OPEN, after: $endCursor) {
      totalCount pageInfo { hasNextPage endCursor }
      nodes {
        id number state${includeBody ? ' body title' : ''}
        issueDependenciesSummary { blockedBy }
        labels(first: 100) { totalCount pageInfo { hasNextPage endCursor } nodes { name } }
        issueFieldValues(first: 100) {
          totalCount pageInfo { hasNextPage endCursor }
          nodes { __typename ... on IssueFieldSingleSelectValue {
            name field { ... on IssueFieldSingleSelect { name } }
          } }
        }
      }
    }
  }
}`;
const count = value => Number.isSafeInteger(value) && value >= 0;
const unique = values => new Set(values).size === values.length;
const lower = value => value.replace(/[A-Z]/g, letter => letter.toLowerCase());
const integrity = (condition, problem) => requireThat(condition, `GitHub issue census: ${problem}`, EXIT.transient);
const opaquePlanningTypes = new Set([
  'IssueFieldDateValue', 'IssueFieldMultiSelectValue', 'IssueFieldNumberValue', 'IssueFieldTextValue',
]);
const rank = priority => {
  const i = ['urgent', 'high', 'medium', 'low'].indexOf(priority);
  return i === -1 ? 4 : i;
};

function page(connection) {
  integrity(count(connection?.totalCount) && Array.isArray(connection.nodes) &&
    typeof connection.pageInfo?.hasNextPage === 'boolean' &&
    (connection.nodes.length ? text(connection.pageInfo.endCursor) : connection.pageInfo.endCursor === null),
  'malformed connection');
  return connection;
}
function complete(connection) {
  const { nodes, totalCount, pageInfo } = page(connection);
  // Nested pagination is not safe to assume complete: fail rather than use a
  // partial label or Priority list (including on ineligible issues).
  integrity(!pageInfo.hasNextPage && nodes.length === totalCount, 'incomplete labels or Planning values');
  return nodes;
}

export function openIssueCensus(pages, repo) {
  integrity(Array.isArray(pages) && pages.length > 0, 'missing pages');
  let total;
  const cursors = new Set();
  const issues = pages.flatMap((response, index) => {
    const repository = response?.data?.repository;
    integrity(repository && (!Object.hasOwn(response, 'errors') ||
      (Array.isArray(response.errors) && response.errors.length === 0)) &&
      text(repository.nameWithOwner) && lower(repository.nameWithOwner) === lower(repo), 'GraphQL error or repository mismatch');
    const { nodes, totalCount, pageInfo } = page(repository.issues);
    const { endCursor, hasNextPage } = pageInfo;
    integrity(hasNextPage === (index < pages.length - 1) && (pages.length === 1 || nodes.length > 0) &&
      !cursors.has(endCursor) && (total === undefined || total === totalCount), 'inconsistent pagination');
    total = totalCount;
    cursors.add(endCursor);
    return nodes;
  });
  integrity(issues.length === total, 'incorrect issue count');
  const validated = issues.map(issue => {
    integrity(text(issue?.id) && count(issue.number) && issue.number > 0 && issue.state === 'OPEN' &&
      count(issue.issueDependenciesSummary?.blockedBy), 'malformed open issue');
    const labels = complete(issue.labels).map(label => label?.name);
    integrity(labels.every(text) && unique(labels), 'invalid or duplicate labels');
    const values = complete(issue.issueFieldValues);
    const selects = new Map();
    for (const value of values) {
      if (value?.__typename !== 'IssueFieldSingleSelectValue') {
        // The query requests only the discriminator for these union members.
        integrity(opaquePlanningTypes.has(value?.__typename) && Object.hasOwn(value, '__typename') &&
          Reflect.ownKeys(value).length === 1, 'invalid Planning field type or payload');
        continue;
      }
      integrity(text(value.field?.name) && text(value.name), 'invalid single-select value');
      const name = lower(value.field.name);
      integrity(!selects.has(name), 'duplicate Planning field');
      selects.set(name, lower(value.name));
    }
    return { id: issue.id, number: issue.number, blockedBy: issue.issueDependenciesSummary.blockedBy,
      labels, body: issue.body, title: issue.title, priority: selects.get('priority') };
  });
  integrity(unique(validated.map(issue => issue.id)) && unique(validated.map(issue => issue.number)), 'duplicate issue identity');
  return validated;
}

/**
 * Only a candidate this worker can select has precedence. Each candidate is
 * admitted at most once, so callers see one admission callback per issue.
 * @param {(release: {source: string, publication: string, version: string}, number: number) => void | boolean} [onUpgrade]
 * @param {() => void} [onUpgradeHold]
 * @param {(number: number, candidate: {number: number, id: string, body: string | null}) => string | undefined} [skip] First hold code, if any.
 * @param {(number: string) => string | undefined} [requestedState] Diagnostic lookup only for an issue absent from the open census.
 * @returns {{number?: number, issue?: number, reason?: string}}
 */
export function chooseIssue(pages, repo, mode, explicit, upgradeDir = undefined, onUpgrade = undefined, onUpgradeHold = undefined, skip = undefined, routing = undefined, requestedState = undefined) {
  const validated = openIssueCensus(pages, repo);
  const experiment = mode === 'experiment';
  const urgent = ({ priority }) => priority === 'urgent';
  const candidateRejection = issue => {
    if (issue.blockedBy !== 0) return 'not-candidate:blocked-by';
    if (issue.labels.includes('blocked')) return 'not-candidate:label';
    if (issue.labels.includes('deferred')) return 'not-candidate:deferred';
    if (issue.labels.includes('experiment') !== (experiment && !routing)) return 'not-candidate:label';
  };
  const candidates = validated.filter(issue => !candidateRejection(issue))
    .sort((a, b) => rank(a.priority) - rank(b.priority) || a.number - b.number);
  const routes = new Map();
  const admissionRejection = candidate => {
    const { number, labels, body } = candidate;
    const reason = skip?.(number, candidate);
    if (reason) return reason;
    if (routing) {
      const route = routing.classify(candidate);
      if (route === 'experiment' && routing.manualExperiment && !(experiment && explicit === String(number))) {
        return 'hold:manual-experiment';
      }
      if (route === 'experiment' && labels.includes(upgradeLabel)) return 'not-candidate:label';
      routes.set(number, route);
    } else if (experiment) return labels.includes(upgradeLabel) ? 'not-candidate:label' : undefined;
    if (!labels.includes(upgradeLabel)) return;
    const result = upgradeAdmission(upgradeDir, repo, number, body);
    if (result.hold) {
      console.error(`workflow-kit: holding ${repo}#${number}: ${result.hold}`);
      // Another issue's missing evidence is not a failure of the requested one.
      if (!explicit || String(number) === explicit) onUpgradeHold?.();
      return 'hold:kit-upgrade';
    }
    if (onUpgrade?.(result.release, number) === false) return 'hold:kit-upgrade';
  };
  const admits = candidate => !admissionRejection(candidate);
  const matchesRoute = candidate => !routing || routes.get(candidate.number) === mode;
  if (!explicit) {
    const first = candidates.find(admits);
    return first && matchesRoute(first) ? { number: first.number } : {};
  }
  const reject = reason => ({ issue: Number(explicit), reason });
  const requested = validated.find(({ number }) => String(number) === explicit);
  if (!requested) return reject(requestedState?.(explicit) === 'CLOSED' ? 'not-candidate:closed' : 'not-candidate:missing');
  const ineligible = candidateRejection(requested);
  if (ineligible) return reject(ineligible);
  if ((!experiment || routing) && !routing?.continuing && !urgent(requested)) {
    const preceding = candidates.filter(urgent).find(admits);
    if (preceding) return reject(`urgent-precedence:${preceding.number}`);
  }
  const reason = admissionRejection(requested);
  if (reason) return reject(reason);
  return matchesRoute(requested) ? { number: requested.number } : reject('not-candidate:route');
}

export function select(args) {
  if (args.length === 1 && args[0] === '--kit-upgrade-version') {
    process.stdout.write('1\n');
    return;
  }
  if (args.length === 1 && args[0] === '--urgent-precedence-version') {
    process.stdout.write(`${URGENT_PRECEDENCE_VERSION}\n`);
    return;
  }
  if (args.length === 1 && args[0] === '--policy-version') {
    process.stdout.write(`${POLICY_VERSION}\n`);
    return;
  }
  const { values, positionals } = options(args, { mode: { type: 'string' }, repo: { type: 'string' },
    'cooldown-state': { type: 'string' } }, true);
  const mode = values.mode ?? 'delivery';
  const repo = values.repo ?? process.env.GH_REPO;
  const [issue] = positionals;
  requireThat((mode === 'delivery' || mode === 'experiment') && typeof repo === 'string' && repoSlug.test(repo) &&
    positionals.length <= 1 && (!issue || positive.test(issue)),
  'select [--mode delivery|experiment] [--repo OWNER/REPO (or GH_REPO)] [--cooldown-state DIR] [ISSUE]');
  const state = values['cooldown-state'];
  const cooldown = state && coolingDown(resolve(state, mode === 'experiment' ? 'experiment' : '.'), issue);
  const excluded = JSON.parse(process.env.A4S_DISPATCH_EXCLUSIONS ?? '[]');
  requireThat(Array.isArray(excluded) && excluded.every(n => typeof n === 'string' && positive.test(n)),
    'Invalid dispatch exclusions', EXIT.transient);
  const held = new Set(excluded);
  const { number, reason } = findIssue(repo, mode, issue || undefined, undefined, undefined, undefined, undefined,
    number => held.has(String(number)) ? 'hold:dispatch-exclusion' : cooldown && cooldown(number) ? 'hold:cooldown' : undefined);
  if (reason) console.error(`workflow-kit: ${ineligibleMessage(reason)}`);
  if (number !== undefined) process.stdout.write(`${number}\n`);
}

export function fetchOpenIssuePages(repo, includeBody = true) {
  const [owner, name] = repo.split('/');
  const output = checked('gh', ['api', 'graphql', '--hostname', 'github.com', '--paginate', '--slurp',
    '-f', `owner=${owner}`, '-f', `repo=${name}`, '-f', `query=${query(includeBody)}`], EXIT.transient,
  { env: { ...process.env, GH_PROMPT_DISABLED: '1' } });
  try { return JSON.parse(output); } catch { integrity(false, 'invalid JSON'); }
}

// Absence from the open census establishes ineligibility already. This
// best-effort read only distinguishes closure from an unconfirmed absence.
function requestedIssueState(repo, number) {
  try {
    const output = checked('gh', ['issue', 'view', number, '--repo', repo, '--json', 'number,state'], EXIT.transient,
      { env: { ...process.env, GH_PROMPT_DISABLED: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
    const issue = JSON.parse(output);
    if (issue?.number === Number(number)) return issue.state;
  } catch { /* The open census remains authoritative. */ }
}

/**
 * @param {string} repo @param {string} mode @param {string} [issue]
 * @param {() => void} [onInvalidShape]
 * @param {string} [upgradeDir]
 * @param {(release: {source: string, publication: string, version: string}, number: number) => void | boolean} [onUpgrade]
 * @param {() => void} [onUpgradeHold]
 * @param {(number: number) => string | undefined} [skip]
 */
export function findIssue(repo, mode, issue, onInvalidShape, upgradeDir = kitUpgradeDir(), onUpgrade, onUpgradeHold, skip, routing = undefined) {
  const pages = fetchOpenIssuePages(repo);
  const selected = chooseIssue(pages, repo, mode, issue, upgradeDir, onUpgrade, onUpgradeHold, (number, candidate) => {
    const hold = skip?.(number);
    if (hold) return hold;
    if (mode === 'delivery' || routing) {
      try {
        if (activePostLand({ config: { repo }, issue: number })) return 'hold:post-land';
      } catch (error) {
        console.error(`workflow-kit: holding ${repo}#${number}: ${error.message}`);
        return 'hold:post-land';
      }
    }
    const problem = prerequisiteProblem(repo, candidate);
    if (problem) {
      console.error(`workflow-kit: ${problem}`);
      return `prerequisite:${problem}`;
    }
  }, routing, number => requestedIssueState(repo, number));
  // Routine body shape is advisory; the publication marker is only for upgrades.
  if (onInvalidShape && pages.some(({ data }) => data.repository.issues.nodes.some(({ body }) =>
    (typeof body === 'string' || body === null) && issueShapeErrors(body ?? '').length))) onInvalidShape();
  return selected;
}
