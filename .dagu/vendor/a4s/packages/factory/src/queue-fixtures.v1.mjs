// Synthetic GraphQL snapshots, not GitHub exports. Expectations are fixed,
// independent of the production selector and read-only audit implementation.
const connection = (nodes, more = false, cursor = nodes.length ? 'end' : null, totalCount = nodes.length) =>
  ({ nodes, totalCount, pageInfo: { hasNextPage: more, endCursor: cursor } });
const issue = (number, priority, labels = [], blockedBy = 0, extra = {}) => ({
  id: `issue-${number}`, number, state: 'OPEN', labels: connection(labels.map(name => ({ name }))),
  issueDependenciesSummary: { blockedBy }, issueFieldValues: connection(priority ? [
    { __typename: 'IssueFieldSingleSelectValue', name: priority, field: { name: 'Priority' } },
  ] : [{ __typename: 'IssueFieldTextValue' }]), ...extra,
});
const page = (repo, nodes, more, cursor, total) => ({ data: { repository: {
  nameWithOwner: repo, issues: connection(nodes.map(node => ({ url: `https://github.com/${repo}/issues/${node.number}`, ...node })), more, cursor, total),
} } });

export function selectorCases(repo) {
  const one = (...nodes) => [page(repo, nodes)];
  const fixture = (id, pages, stdout, args = [], status = 0) => ({ id, snapshot: { pages, args }, expected: { stdout, status } });
  const ranked = one(issue(5, 'High'), issue(2, 'hIgH', ['ready', 'risk:low', 'renovate']), issue(1, 'Medium'));
  const laterUrgent = [page(repo, [issue(1, 'High')], true, 'p1', 2), page(repo, [issue(9, 'URGENT', ['deferred'])], false, 'p2', 2)];
  const experiments = one(issue(11, 'Urgent', ['blocked']), issue(12, 'High', ['experiment']),
    issue(13, 'High', ['blocked', 'experiment']), issue(14, 'Low', ['experiment'], 1),
    issue(15, 'High', ['experiment', 'deferred']), issue(16, 'Medium', ['experiment']), issue(17, 'Urgent', [], 1));
  const cases = [
    fixture('unlabeled-default', one(issue(1, 'High')), '1'),
    fixture('metadata-and-deterministic-tie', ranked, '2'),
    fixture('explicit-eligible-but-not-first', ranked, '5', ['5']),
    fixture('closed-not-in-open-census', ranked, '', ['42']),
    fixture('unknown-priority-last', one(issue(1, 'ASAP'), issue(2), issue(4, 'Low')), '4'),
    fixture('unset-and-unknown-tie', one(issue(2, 'ASAP'), issue(1)), '1'),
    fixture('blocked-and-deferred-excluded', one(issue(1, 'High', ['ready', 'blocked']), issue(2, 'High', ['deferred']), issue(3)), '3'),
    fixture('empty-complete-census', one(), ''),
    fixture('urgent-on-later-page', laterUrgent, ''),
    fixture('explicit-cannot-bypass-urgent-hold', laterUrgent, '', ['1']),
    fixture('eligible-urgent-wins', [laterUrgent[0], page(repo, [issue(9, 'Urgent')], false, 'p2', 2)], '9'),
    fixture('delivery-excludes-experiments', one(issue(3, 'High', ['experiment']), issue(4, 'Low')), '4'),
    fixture('explicit-delivery-excludes-experiments', experiments, '', ['12']),
    fixture('experiment-explicit-ignores-delivery-hold', experiments, '12', ['--mode', 'experiment', '12']),
    ...['13', '14', '15', '17'].map(n => fixture(`experiment-excluded-${n}`, experiments, '', ['--mode', 'experiment', n])),
    fixture('experiment-default', experiments, repo === 'pablontiv/homeserver' ? '' : '12', ['--mode', 'experiment']),
  ];
  const regressions = {
    'pablontiv/a4s': [[1806]],
    'pablontiv/nixos': [[259, 255]],
    'pablontiv/headroom': [[230, 229], [277, 203, 275]],
  }[repo] ?? [];
  for (const group of regressions) {
    const [subject, openBlocker = 9001, ...closedLinks] = group;
    const link = (number, state) => ({ url: `https://github.com/${repo}/issues/${number}`, state });
    const openLink = link(openBlocker, 'OPEN');
    // Also model a cross-repo blocker; only the native open count can grant eligibility.
    if (repo === 'pablontiv/a4s') openLink.url = 'https://github.com/pablontiv/homeserver/issues/9001';
    cases.push(fixture(`regression-${group.join('-')}-open-native-blocker`, one(issue(subject, 'High', ['ready'], 1,
      { blockedBy: connection([openLink, ...closedLinks.map(n => link(n, 'CLOSED'))]) })), '', [String(subject)]));
    const closed = { blockedBy: connection([{ ...openLink, state: 'CLOSED' }, ...closedLinks.map(n => link(n, 'CLOSED'))]) };
    cases.push(fixture(`regression-${group.join('-')}-closed-native-blockers`, one(issue(subject, 'High', [], 0, closed)), String(subject)));
    cases.push(fixture(`regression-${group.join('-')}-closure-is-not-authorization`, one(issue(subject, 'High', ['blocked'], 0, closed)), '', [String(subject)]));
    cases.push(fixture(`regression-${group.join('-')}-closure-does-not-select-experiment`, one(issue(subject, 'High', [], 0, closed)), '',
      ['--mode', 'experiment', String(subject)]));
  }
  cases.push(fixture('native-cross-repo-blocker', one(issue(1, 'High', ['ready'], 1, { blockedBy: connection([
    { url: 'https://github.com/another/repo/issues/4', state: 'OPEN' },
  ]) }), issue(2)), '2'));
  const bad = (id, pages, args) => fixture(id, pages, '', args, 'nonzero');
  function mutated(id, change) {
    const snapshot = structuredClone(ranked);
    change(snapshot[0].data.repository.issues.nodes[0], snapshot[0].data.repository.issues, snapshot[0]);
    return bad(id, snapshot);
  }
  cases.push({ id: 'gh-failure-with-usable-data', snapshot: { pages: ranked, args: [], ghStatus: 1 }, expected: { status: 'nonzero', stdout: '' } },
    bad('invalid-mode', ranked, ['--mode', 'bogus']), bad('invalid-explicit-issue', ranked, ['0']),
    bad('non-json', '{'), bad('no-pages', []), bad('unfinished-pages', [laterUrgent[0]]),
    bad('repeated-cursor', [laterUrgent[0], page(repo, [issue(9)], false, 'p1', 2)]),
    bad('premature-terminal-page', [page(repo, [issue(1)], false, 'p1', 2), laterUrgent[1]]),
    bad('changed-total', [laterUrgent[0], page(repo, [issue(9)], false, 'p2', 3)]),
    bad('duplicate-issue-across-pages', [laterUrgent[0], page(repo, [issue(1)], false, 'p2', 2)]),
    bad('empty-later-page', [laterUrgent[0], page(repo, [], false, null, 2)]),
    mutated('graphql-errors-with-usable-data', (_, __, response) => { response.errors = [{ message: 'partial data' }]; }),
    mutated('malformed-errors-field', (_, __, response) => { response.errors = {}; }),
    mutated('missing-native-blocker-count', row => { delete row.issueDependenciesSummary; }),
    mutated('malformed-native-blocker-count', row => { row.issueDependenciesSummary.blockedBy = '0'; }),
    mutated('malformed-label', row => { row.labels = connection([{}]); }),
    mutated('missing-label-page', row => { row.labels = connection([], false, null, 1); }),
    mutated('incomplete-planning-values', row => { row.issueFieldValues.pageInfo.hasNextPage = true; }),
    mutated('missing-priority-value', row => { delete row.issueFieldValues.nodes[0].name; }),
    mutated('duplicate-id', (row, issues) => { row.id = issues.nodes[1].id; }),
    mutated('closed-in-open-census', row => { row.state = 'CLOSED'; }),
    mutated('missing-page-cursor', (_, issues) => { delete issues.pageInfo.endCursor; }));
  return cases;
}

export const lifecycleCases = [
  { id: 'escalate-blocked', command: 'escalate', labels: [], state: 'OPEN', expected: { labels: ['blocked'], state: 'OPEN', status: 0 } },
  { id: 'escalate-even-if-comment-fails', command: 'escalate', labels: [], state: 'OPEN', failComment: true,
    expected: { labels: ['blocked'], state: 'OPEN', status: 'nonzero' } },
  { id: 'close-after-landing', command: 'close', labels: [], state: 'OPEN', expected: { labels: [], state: 'CLOSED', status: 0 } },
];
