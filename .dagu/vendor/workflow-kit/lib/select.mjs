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
 * @param {(number: number, candidate: {number: number, id: string, body: string | null}) => boolean} [skip]
 * @param {false|'legacy'|'original'} [legacyHold] Original pins hold even for blocked Urgents.
 */
export function chooseIssue(pages, repo, mode, explicit, upgradeDir = undefined, onUpgrade = undefined, onUpgradeHold = undefined, skip = undefined, legacyHold = false) {
  const validated = openIssueCensus(pages, repo);
  const experiment = mode === 'experiment';
  const urgent = ({ priority }) => priority === 'urgent';
  const hold = legacyHold && !experiment && validated.some(issue =>
    urgent(issue) && (legacyHold === 'original' || !issue.labels.includes('blocked')));
  const candidates = validated.filter(issue => issue.blockedBy === 0 &&
    !issue.labels.includes('blocked') && !issue.labels.includes('deferred') &&
    issue.labels.includes('experiment') === experiment && (!hold || urgent(issue)))
    .sort((a, b) => rank(a.priority) - rank(b.priority) || a.number - b.number);
  const admit = candidate => {
    const { number, labels, body } = candidate;
    if (skip?.(number, candidate)) return false;
    if (experiment) return !labels.includes(upgradeLabel);
    if (!labels.includes(upgradeLabel)) return true;
    const result = upgradeAdmission(upgradeDir, repo, number, body);
    if (result.hold) {
      console.error(`workflow-kit: holding ${repo}#${number}: ${result.hold}`);
      // Another issue's missing evidence is not a failure of the requested one.
      if (!explicit || String(number) === explicit) onUpgradeHold?.();
      return false;
    }
    return onUpgrade?.(result.release, number) !== false;
  };
  if (!explicit) return candidates.find(admit)?.number;
  const requested = candidates.find(({ number }) => String(number) === explicit);
  if (!requested || (!experiment && !urgent(requested) && candidates.filter(urgent).some(admit))) return undefined;
  return admit(requested) ? requested.number : undefined;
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
  const selected = findIssue(repo, mode, issue || undefined, undefined, undefined, undefined, undefined,
    number => held.has(String(number)) || Boolean(cooldown && cooldown(number)));
  if (selected !== undefined) process.stdout.write(`${selected}\n`);
}

export function fetchOpenIssuePages(repo, includeBody = true) {
  const [owner, name] = repo.split('/');
  const output = checked('gh', ['api', 'graphql', '--hostname', 'github.com', '--paginate', '--slurp',
    '-f', `owner=${owner}`, '-f', `repo=${name}`, '-f', `query=${query(includeBody)}`], EXIT.transient,
  { env: { ...process.env, GH_PROMPT_DISABLED: '1' } });
  try { return JSON.parse(output); } catch { integrity(false, 'invalid JSON'); }
}

/**
 * @param {string} repo @param {string} mode @param {string} [issue]
 * @param {() => void} [onInvalidShape]
 * @param {string} [upgradeDir]
 * @param {(release: {source: string, publication: string, version: string}, number: number) => void | boolean} [onUpgrade]
 * @param {() => void} [onUpgradeHold]
 * @param {(number: number) => boolean} [skip]
 * @param {false|'legacy'|'original'} [legacyHold]
 */
export function findIssue(repo, mode, issue, onInvalidShape, upgradeDir = kitUpgradeDir(), onUpgrade, onUpgradeHold, skip, legacyHold) {
  const pages = fetchOpenIssuePages(repo);
  const selected = chooseIssue(pages, repo, mode, issue, upgradeDir, onUpgrade, onUpgradeHold, (number, candidate) => {
    if (skip?.(number)) return true;
    if (mode === 'delivery') {
      try {
        if (activePostLand({ config: { repo }, issue: number })) return true;
      } catch (error) {
        console.error(`workflow-kit: holding ${repo}#${number}: ${error.message}`);
        return true;
      }
    }
    const problem = prerequisiteProblem(repo, candidate);
    if (problem) console.error(`workflow-kit: ${problem}`);
    return Boolean(problem);
  }, legacyHold);
  // Routine body shape is advisory; the publication marker is only for upgrades.
  if (onInvalidShape && pages.some(({ data }) => data.repository.issues.nodes.some(({ body }) =>
    (typeof body === 'string' || body === null) && issueShapeErrors(body ?? '').length))) onInvalidShape();
  return selected;
}
