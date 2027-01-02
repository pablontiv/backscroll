import { readdirSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { checked, directory, EXIT, locked, lstat, options, positive, repoSlug, requireThat, text } from './runtime.mjs';
import { json, readJson } from './lane.mjs';
import { discoverLanes, sharedJournalDirectory } from './lane-registry.mjs';
import { confirmedRelayedL3Issues, recoveryStatusNotice } from './t3-notice.mjs';
import { activePostLand, postLandRecordName } from './post-land.mjs';
import { reconcileExclusionDigest } from './recovery.mjs';
import { kitSourceRepo } from './source-repository.mjs';
import { noticeText, recoveryRequest } from './recovery-notice.mjs';
import { unsafeText } from './experiment-report.mjs';

const labelsOfInterest = ['blocked', 'deferred', 'experiment'];
const connection = 'totalCount pageInfo { hasNextPage endCursor }';
const repository = 'repository(owner: $owner, name: $repo)';
const issuesQuery = `query StrandedExclusions($owner: String!, $repo: String!, $endCursor: String) {
  ${repository} { nameWithOwner issues(first: 100, states: OPEN, after: $endCursor) {
    ${connection} nodes {
      number state title body author { login __typename }
      issueDependenciesSummary { blockedBy }
      labels(first: 100) { ${connection} nodes { name } }
      assignees(first: 100) { ${connection} nodes { login } }
    }
  } }
}`;
const commentsQuery = `query StrandedExclusionComments($owner: String!, $repo: String!, $number: Int!, $endCursor: String) {
  ${repository} { nameWithOwner issue(number: $number) { number state
    comments(first: 100, after: $endCursor) { ${connection} nodes { id body } }
  } }
}`;

const verify = (condition, repo, problem) => requireThat(condition,
  `Stranded exclusion census (${repo}): ${problem}`, EXIT.transient);
const count = n => Number.isSafeInteger(n) && n >= 0;
const unique = values => new Set(values).size === values.length;

function complete(pages, repo) {
  let total;
  const cursors = new Set();
  const rows = pages.flatMap((page, index) => {
    const { nodes, totalCount, pageInfo } = page ?? {};
    verify(Array.isArray(nodes) && count(totalCount) && (total === undefined || total === totalCount) &&
      pageInfo?.hasNextPage === (index < pages.length - 1) && !cursors.has(pageInfo.endCursor) &&
      (nodes.length ? text(pageInfo.endCursor) : pages.length === 1 && pageInfo.endCursor === null), repo, 'incomplete connection');
    total = totalCount;
    cursors.add(pageInfo.endCursor);
    return nodes;
  });
  verify(rows.length === total, repo, 'incorrect connection count');
  return rows;
}

function readPages(repo, query, number = undefined) {
  const [owner, name] = repo.split('/');
  // GraphQL queries only: neither the census nor its evidence reads mutate GitHub.
  const pages = json(checked('gh', ['api', 'graphql', '--hostname', 'github.com', '--paginate', '--slurp',
    '-f', `owner=${owner}`, '-f', `repo=${name}`, '-f', `query=${query}`,
    ...(number === undefined ? [] : ['-F', `number=${number}`])], EXIT.transient,
  { env: { ...process.env, GH_PROMPT_DISABLED: '1' } }));
  verify(Array.isArray(pages) && pages.length, repo, 'missing GraphQL pages');
  return pages.map(page => {
    const result = page?.data?.repository;
    verify(result?.nameWithOwner?.toLowerCase?.() === repo.toLowerCase() &&
      (!Object.hasOwn(page, 'errors') || (Array.isArray(page.errors) && page.errors.length === 0)), repo, 'GraphQL error or repository mismatch');
    if (number === undefined) return result.issues;
    verify(result.issue?.number === number && result.issue.state === 'OPEN', repo, 'issue changed during census');
    return result.issue.comments;
  });
}

function recordedLine(sources, key) {
  const pattern = new RegExp(`^\\s*(?:[-*]\\s+)?(?:\\*\\*)?(?:${key})(?:\\*\\*)?:\\s*(?:\\*\\*)?\\s*(.+?)\\s*$`, 'i');
  for (const source of sources) {
    const value = source.split(/\r?\n/).map(line => pattern.exec(line)?.[1]).filter(Boolean).at(-1)?.replace(/^`([^`]+)`$/, '$1');
    if (text(value) && !unsafeText(value)) return value.slice(0, 400);
  }
}

export function strandedIssues({ name: lane, repo }, owned) {
  const issues = complete(readPages(repo, issuesQuery), repo);
  verify(unique(issues.map(issue => issue?.number)), repo, 'duplicate issue');
  return issues.flatMap(issue => {
    verify(count(issue?.number) && issue.number > 0 && issue.state === 'OPEN' && text(issue.title) &&
      typeof issue.body === 'string' && (issue.author === null || (text(issue.author?.login) && text(issue.author?.__typename))) &&
      count(issue.issueDependenciesSummary?.blockedBy), repo, 'malformed issue');
    const labels = complete([issue.labels], repo).map(label => label?.name?.toLowerCase?.());
    const assignees = complete([issue.assignees], repo).map(user => user?.login);
    verify(labels.every(text) && unique(labels) && assignees.every(text) && unique(assignees), repo, 'malformed labels or assignees');
    const excluded = labelsOfInterest.filter(label => labels.includes(label));
    const url = `https://github.com/${repo.toLowerCase()}/issues/${issue.number}`;
    const dashboard = /^(?:dependency|renovate) dashboard$/i.test(issue.title.trim()) &&
      (issue.author?.__typename === 'Bot' || /renovate/i.test(issue.author?.login ?? ''));
    // GitHub's summary counts open native blockers, including cross-repo ones.
    if (!labels.includes('blocked') || dashboard || issue.issueDependenciesSummary.blockedBy || owned.has(url)) return [];
    const comments = complete(readPages(repo, commentsQuery, issue.number), repo);
    verify(comments.every(row => text(row?.id) && typeof row.body === 'string') && unique(comments.map(row => row.id)),
      repo, 'malformed comments');
    const sources = [...comments.map(row => row.body).reverse(), issue.body];
    const reason = recordedLine(sources, 'blocked reason|hold reason|reason');
    // Preserve the old fingerprint so the wording change does not replay an
    // acknowledged digest item.
    const legacy = { url, lane, labels: excluded,
      reason: recordedLine(sources, `(?:${excluded.join('|')}|hold) reason|reason`) ?? 'Not recorded',
      owner: recordedLine(sources, 'next owner') ?? (assignees.length ? assignees.sort().map(login => `@${login}`).join(', ') : 'Operator (triage)') };
    const title = noticeText(issue.title);
    return [{ url, title: `Bloqueado: ${repo.split('/').at(-1)} #${issue.number} — ${title}`,
      reason: noticeText(reason), action: recoveryRequest(reason), legacy }];
  });
}

export function reconcileExclusions(args) {
  const { values } = options(args, { project: { type: 'string' }, suspended: { type: 'string' } });
  requireThat(text(values.project), 'reconcile-exclusions --project DIR --suspended JSON');
  const project = realpathSync(values.project);
  const suspended = json(values.suspended ?? 'null');
  requireThat(Array.isArray(suspended) && suspended.every(text), 'Missing dispatch suspension snapshot', EXIT.transient);
  const queue = sharedJournalDirectory();
  directory(queue, { create: true });
  const path = join(queue, 'stranded-exclusions.json');
  locked(`${path}.lock`, () => {
    const lanes = new Map();
    const repositories = new Map();
    const ownedIssues = confirmedRelayedL3Issues();
    for (const lane of discoverLanes()) {
      if (suspended.includes(lane.name)) continue;
      const repo = lane.env.GH_REPO?.toLowerCase();
      requireThat(repoSlug.test(repo ?? ''), `Missing repository for lane ${lane.name}`, EXIT.transient);
      const config = { name: lane.name, repo };
      lanes.set(lane.name, config);
      if (!repositories.has(repo)) repositories.set(repo, config);
      const state = resolve(lane.root, lane.env.STATE_DIR ?? '.dagu/state');
      const experimentState = resolve(lane.root, lane.env.EXPERIMENT_STATE_DIR ?? join(state, 'experiment'));
      for (const dir of new Set([state, experimentState])) {
        const receipts = join(dir, 'incidents');
        for (const name of lstat(receipts) ? readdirSync(receipts) : []) {
          const issue = /^([1-9]\d*)\.l3\.json$/.exec(name)?.[1];
          if (issue) ownedIssues.add(`https://github.com/${repo}/issues/${issue}`);
        }
      }
    }
    for (const file of readdirSync(queue).filter(name => postLandRecordName.test(name))) {
      const stop = readJson(join(queue, file));
      const repo = stop?.repo?.toLowerCase();
      const config = lanes.get(stop?.lane);
      // Only legacy post-land handoffs owned a blocked label.
      if (config && repo === config.repo && positive.test(stop.issue ?? '') &&
          stop.cycle === undefined && stop.pendingCycle === undefined && activePostLand({ config, issue: stop.issue, queue })) {
        ownedIssues.add(`https://github.com/${repo}/issues/${stop.issue}`);
      }
    }
    const census = [...repositories.values()].flatMap(config => strandedIssues(config, ownedIssues)).sort((a, b) => a.url.localeCompare(b.url));
    reconcileExclusionDigest(path, census, (sequence, body, observeOnly) => recoveryStatusNotice({ queue,
      config: { root: project, repo: kitSourceRepo }, identity: `stranded-exclusions:${sequence}` }, 'digest', body,
      { subject: 'digest:stranded-exclusions', title: 'Issues bloqueados sin recuperación asignada', observeOnly }));
  });
}
