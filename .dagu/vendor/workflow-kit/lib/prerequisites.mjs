import { parseSections } from './issue-shape.mjs';
import { checked, EXIT } from './runtime.mjs';

const issueUrl = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/([1-9]\d*)$/i;
export const githubIssueUrl = (repo, number) => `https://github.com/${repo.toLowerCase()}/issues/${number}`;
export const canonicalIssueUrl = url => typeof url === 'string' && issueUrl.test(url) ? url.toLowerCase() : undefined;
export function prerequisiteRef(ref, repo) {
  return /^[1-9]\d*$/.test(ref) && repo ? githubIssueUrl(repo, ref) : canonicalIssueUrl(ref.replace(/\/$/, ''));
}
export const splitToken = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const cutoverPrefix = '<!-- a4s-split-cutover:';
export const splitCutoverLine = (state, token) => `${cutoverPrefix} ${state} ${token} -->\n`;
export function splitCutover(body) {
  if (!body.startsWith(cutoverPrefix)) return;
  const [line] = body.split('\n', 1);
  const match = /^<!-- a4s-split-cutover: (pending|complete) (\S+) -->$/.exec(line);
  if (!match || !splitToken.test(match[2])) throw new Error('Malformed split cutover');
  return { state: match[1], token: match[2], body: body.slice(line.length + 1) };
}
export const splitMetadata = (source, refs, token) => `<!-- a4s-split-source: ${source} -->\n` +
  (token ? `<!-- a4s-split-claim: ${token} -->\n` : '') +
  refs.map(ref => `<!-- a4s-inherited-prerequisite: ${ref} -->\n`).join('');

export function prerequisiteDeclarations(body, repo) {
  const refs = new Set();
  let source, token;
  const add = ref => {
    const url = ref && prerequisiteRef(ref, repo);
    if (!url) throw new Error('Malformed prerequisite reference');
    refs.add(url);
  };
  for (const { line, fenced } of parseSections(body).sections.get('blocked by') ?? []) {
    if (!fenced && /^- Prerequisite\b/.test(line)) add(/^- Prerequisite (\S+):/.exec(line)?.[1]);
  }
  for (const line of body.split(/\r?\n/)) {
    if (line.startsWith('<!-- a4s-inherited-prerequisite:')) add(/^<!-- a4s-inherited-prerequisite: (\S+) -->$/.exec(line)?.[1]);
    if (line.startsWith('<!-- a4s-split-source:')) {
      const url = canonicalIssueUrl(/^<!-- a4s-split-source: (\S+) -->$/.exec(line)?.[1]);
      if (!url || source || !url.startsWith(`https://github.com/${repo.toLowerCase()}/issues/`)) throw new Error('Malformed split source');
      source = url;
    }
    if (line.startsWith('<!-- a4s-split-claim:')) {
      const value = /^<!-- a4s-split-claim: (\S+) -->$/.exec(line)?.[1];
      if (!value || token || !splitToken.test(value)) throw new Error('Malformed split claim');
      token = value;
    }
  }
  if (token && !source) throw new Error('Missing split source');
  return { source, refs, token };
}

export function github(args) {
  return JSON.parse(checked('gh', args, EXIT.transient, { env: { ...process.env, GH_PROMPT_DISABLED: '1' },
    stdio: ['ignore', 'pipe', 'pipe'] }));
}

export function issueStatus(url, splitSource = false) {
  const fields = splitSource ? 'id,url,state,stateReason,body' : 'id,url,state';
  const node = github(['issue', 'view', url, '--json', fields]);
  if (canonicalIssueUrl(node?.url) !== url || !['OPEN', 'CLOSED'].includes(node.state) || !node.id ||
      (splitSource && typeof node.body !== 'string' && node.body !== null)) {
    throw new Error(`Cannot read ${url}`);
  }
  return node;
}

export function nativeLinks(id) {
  const query = `query NativeLinks($id: ID!) { node(id: $id) { ... on Issue {
    id blockedBy(first: 100) { totalCount pageInfo { hasNextPage } nodes { url } }
    blocking(first: 100) { totalCount pageInfo { hasNextPage } nodes { url } }
  } } }`;
  const { data, errors } = github(['api', 'graphql', '--hostname', 'github.com', '-f', `query=${query}`, '-f', `id=${id}`]);
  const node = data?.node;
  const read = connection => {
    const urls = connection?.nodes?.map(link => canonicalIssueUrl(link?.url));
    if (connection?.pageInfo?.hasNextPage !== false || !urls || connection.totalCount !== urls.length ||
        urls.some(url => !url) || new Set(urls).size !== urls.length) throw new Error('Incomplete native dependency links');
    return new Set(urls);
  };
  if ((errors !== undefined && (!Array.isArray(errors) || errors.length)) || node?.id !== id) throw new Error('Cannot read native dependency links');
  return { blockedBy: read(node.blockedBy), blocking: read(node.blocking) };
}

export function prerequisiteProblem(repo, { number, id, body }, status = issueStatus) {
  const url = githubIssueUrl(repo, number);
  try {
    if (typeof body !== 'string' && body !== null) throw new Error('Issue body is unreadable');
    if (splitCutover(body ?? '')) return `${url}: source has a split cutover claim`;
    const { source, refs, token } = prerequisiteDeclarations(body ?? '', repo);
    if (source) {
      if (source === url) throw new Error('Split source is the issue itself');
      const sourceIssue = status(source, true);
      if (sourceIssue.state !== 'CLOSED') return `${url}: split source ${source} has not closed`;
      const marker = splitCutover(sourceIssue.body ?? '');
      if ((token || marker) &&
          (sourceIssue.stateReason !== 'NOT_PLANNED' || marker?.state !== 'complete' || marker.token !== token)) {
        return `${url}: split source ${source} did not complete this cutover`;
      }
    }
    const open = [...refs].filter(ref => status(ref).state !== 'CLOSED');
    if (open.length) {
      let links;
      try { links = nativeLinks(id).blockedBy; }
      catch { return `${url}: cannot verify native links to ${open.join(', ')}`; }
      const missing = open.filter(ref => !links.has(ref));
      if (missing.length) return `${url}: missing native links to ${missing.join(', ')}`;
      // Also refuse if the summary and prerequisite reads straddle a link write.
      return `${url}: open prerequisites: ${open.join(', ')}`;
    }
  } catch (error) { return `${url}: cannot verify prerequisites: ${error.message}`; }
}

function restIssue(repo, issue) {
  if (!Number.isSafeInteger(issue?.number) || issue.number < 1 || canonicalIssueUrl(issue.html_url) !== githubIssueUrl(repo, issue.number) ||
      !issue.node_id || !['open', 'closed'].includes(issue.state)) throw new Error(`Invalid issue read-back in ${repo}`);
  return { number: issue.number, id: issue.node_id, body: issue.body };
}

export function currentPrerequisiteProblem(repo, number, additionalHold = undefined) {
  try {
    const issue = github(['api', '--hostname', 'github.com', `repos/${repo}/issues/${number}`]);
    if (issue?.number !== Number(number) || issue.pull_request || issue.state !== 'open') throw new Error('Not an open issue');
    return prerequisiteProblem(repo, restIssue(repo, issue)) ?? additionalHold?.(issue);
  } catch (error) { return `${githubIssueUrl(repo, number)}: cannot verify prerequisites: ${error.message}`; }
}

export function prerequisiteExclusions(repo, additionalHold = undefined) {
  const pages = github(['api', '--hostname', 'github.com', '--paginate', '--slurp', `repos/${repo}/issues?state=open&per_page=100`]);
  if (!Array.isArray(pages) || !pages.length || pages.some(page => !Array.isArray(page))) throw new Error('Incomplete open issue history');
  const states = new Map();
  const status = (url, splitSource = false) => {
    const key = splitSource ? `${url}#cutover` : url;
    if (!states.has(key)) states.set(key, issueStatus(url, splitSource));
    return states.get(key);
  };
  return pages.flat().filter(issue => !issue.pull_request).flatMap(issue => {
    const problem = prerequisiteProblem(repo, restIssue(repo, issue), status) ?? additionalHold?.(issue);
    if (!problem) return [];
    console.error(`dispatch: ${problem}`);
    return [String(issue.number)];
  });
}
