import { createHash } from 'node:crypto';
import { constants, closeSync, fstatSync, openSync, readSync, readdirSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { gh, issueView, notifyRun } from './delivery.mjs';
import { unsafeText } from './experiment-report.mjs';
import { issueShapeErrors } from './issue-shape.mjs';
import { requestRcaHygiene } from './issue-hygiene.mjs';
import { emit, json, readFile, readJson, writeJson } from './lane.mjs';
import { checked, directory, EXIT, identifier, locked, lstat, options, positive, repoSlug, requireThat, text } from './runtime.mjs';

const kinds = ['delivery_escalation', 'infrastructure'];
const classes = ['transient', 'systemic-pipeline', 'issue-local', 'rule-conflict', 'ambiguous'];
const taskReasons = ['criteria-conflict', 'credential-enrollment', 'credential-change', 'design', 'physical-evidence', 'rule-change'];
const verdictKeys = ['classification', 'summary', 'root_cause', 'recurrence', 'owner_repo', 'cause_key', 'task_reason', 'ticket_title', 'ticket_body', 'confidence'];
const causeKey = /^[a-z0-9]+(?:[.:-][a-z0-9]+)*$/;
const hash = value => createHash('sha256').update(value).digest('hex');
const markerPrefix = '<!-- dag-rca-cause:';
const issuePattern = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/([1-9][0-9]*)$/i;
const kitBin = fileURLToPath(new URL('../bin', import.meta.url));
const issueCreate = fileURLToPath(new URL('../../factory/src/issue-create.mjs', import.meta.url));
// Leave room for the run prefix and dependency marker. Validate the full body before filing.
const ticketBodyLimit = 2000;
const id = value => text(value) && identifier.test(value);
const maybe = (action, fallback = undefined) => { try { return action(); } catch { return fallback; } };
const safe = (value, limit) => typeof value === 'string' && value.length <= limit && !unsafeText(value);
const excerpt = value => (value ?? '').split(/\r?\n/).map(line => line.trim()).filter(line => text(line) && safe(line, 400)).slice(-6).join('\n');

export function parseVerdict(source) {
  // The contract is a flat object. Count literal top-level keys as well as
  // parsed ones so JSON.parse cannot silently accept duplicate keys.
  const v = maybe(() => JSON.parse(source));
  const keys = [...source.matchAll(/"(?:[^"\\]|\\.)*"\s*:?/gs)].filter(match => match[0].endsWith(':'));
  requireThat(v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === verdictKeys.length &&
    keys.length === verdictKeys.length && verdictKeys.every(key => Object.hasOwn(v, key)) &&
    classes.includes(v.classification) && text(v.summary) && safe(v.summary, 400) &&
    text(v.root_cause) && safe(v.root_cause, 1200) && typeof v.recurrence === 'boolean' &&
    (v.owner_repo === null || (typeof v.owner_repo === 'string' && repoSlug.test(v.owner_repo))) &&
    (v.cause_key === null || (safe(v.cause_key, 120) && causeKey.test(v.cause_key))) &&
    (v.task_reason === null || taskReasons.includes(v.task_reason)) &&
    safe(v.ticket_title, 120) && !v.ticket_title.includes('\n') && safe(v.ticket_body, ticketBodyLimit) &&
    Number.isFinite(v.confidence) && v.confidence >= 0 && v.confidence <= 1 &&
    (v.classification !== 'systemic-pipeline' || !v.owner_repo || (text(v.ticket_title) && text(v.ticket_body))),
  'Invalid RCA verdict contract', EXIT.malformed);
  return v;
}

export function routeVerdict(e, v) {
  const escalate = reason => ({ route: 'escalate_t3', reason });
  if (e.attempts >= e.max) return escalate('RCA attempt cap reached');
  if (e.issue?.rootCause) return escalate('An RCA root-cause issue failed delivery');
  if (!v || v.confidence < 0.85) return escalate(e.taskBlocked ? 'Task block needs clarification' : 'Analysis confidence is insufficient');
  if (e.issue && e.issue.state !== 'OPEN') return { route: 'noop', reason: 'Affected issue is no longer open' };
  if (e.taskBlocked || v.classification === 'rule-conflict') {
    if (v.task_reason === 'criteria-conflict') return { route: 'issue_hygiene', reason: 'Adapt criteria without changing repository rules' };
    if (v.task_reason === 'credential-enrollment') return { route: 'enroll_credential', reason: 'Enroll an existing credential without changing permissions' };
    return escalate(`Task block requires a decision: ${v.task_reason ?? 'unclear requirement'}`);
  }
  if (v.classification === 'transient') return { route: 'requeue', reason: 'Transient failure, including shared outages' };
  if (v.classification === 'ambiguous') return escalate('Cause or ownership remains ambiguous');
  if (v.classification !== 'systemic-pipeline' && !v.recurrence) return escalate('Issue-local failure exhausted delivery attempts');
  if (!v.owner_repo || !v.cause_key) return escalate('Component ownership or cause identity is ambiguous');
  return { route: 'file_issue', reason: 'Recurring or systemic defect' };
}

function dagu(args) {
  return checked(process.env.DAGU_BIN || process.env.DAGU_EXECUTABLE || 'dagu', ['--context', 'local', ...args], EXIT.transient,
    { stdio: ['ignore', 'pipe', 'pipe'] });
}
function registration(dags, dag) {
  const files = ['yaml', 'yml'].map(ext => join(dags, `${dag}.${ext}`)).filter(path => lstat(path));
  requireThat(files.length === 1, 'DAG registration is missing or ambiguous');
  const registered = realpathSync(files[0]);
  requireThat(basename(dirname(registered)) === '.dagu' && lstat(registered)?.isFile(), 'Expected a registered lane-owned DAG');
  return registered;
}
function load(dags, dag, lane) {
  const laneDir = dirname(registration(dags, dag));
  const laneFile = join(laneDir, 'lane.env');
  const raw = parseEnv(readFile(laneFile, 65536));
  requireThat(id(raw.LANE_NAME) && (!lane || lane === raw.LANE_NAME) && text(raw.REPO_ROOT) && isAbsolute(raw.REPO_ROOT) &&
    realpathSync(raw.REPO_ROOT) === dirname(laneDir) && text(raw.GH_REPO) && repoSlug.test(raw.GH_REPO), 'Registered lane identity does not match lane.env');
  const cap = raw.RCA_MAX_ATTEMPTS ?? '2';
  requireThat(positive.test(cap) && Number(cap) <= 1000, 'Invalid RCA_MAX_ATTEMPTS');
  const state = resolve(raw.REPO_ROOT, raw.STATE_DIR ?? '.dagu/state');
  return { config: { name: raw.LANE_NAME, root: raw.REPO_ROOT, repo: raw.GH_REPO, laneFile }, state, max: Number(cap),
    experimentState: resolve(raw.REPO_ROOT, raw.EXPERIMENT_STATE_DIR ?? join(state, 'experiment')) };
}

function history(dag, flags = []) {
  const result = json(dagu(['history', dag, '--from', '1970-01-01', '--format', 'json', ...flags]));
  requireThat(Array.isArray(result) && result.every(row => id(row?.dagRunId) &&
    (text(row.statusLabel) || text(row.status) || Number.isInteger(row.status))) &&
    new Set(result.map(row => row.dagRunId)).size === result.length, 'Malformed Dagu history');
  return result.map(row => ({ runId: row.dagRunId, status: row.statusLabel || row.status,
    startedAt: row.startedAt, finishedAt: row.finishedAt }));
}

function tail(path, limit = 65536) {
  requireThat(directory(dirname(path), { missing: true }), 'Missing log directory');
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    requireThat(info.isFile() && info.nlink === 1, 'Expected a regular log file');
    const bytes = Buffer.alloc(Math.min(info.size, limit));
    const offset = info.size - bytes.length;
    const value = bytes.subarray(0, readSync(fd, bytes, 0, bytes.length, offset)).toString('utf8');
    return offset ? value.slice(value.indexOf('\n') + 1) : value;
  } finally { closeSync(fd); }
}

// Dagu 2.28 persists NodeFailed=2 and NodeAborted=3, without statusLabel.
const failed = status => status === 2 || status === 3 || /^(failed|failure|error|aborted|cancelled)$/i.test(String(status));
const upstream = node => /^upstream (failed|aborted|skipped)$/i.test(node.error ?? '');
const failedNode = node => !upstream(node) && (failed(node.statusLabel || node.status) || text(node.error));
const stepName = node => node?.step?.id || node?.step?.name || node?.name;

function handoffStage(value, nodes) {
  if (!text(value) || value === 'unknown') return;
  const entries = [...value.trim().matchAll(/(?:^|\s)([\w-]+):(-?\d+)(?=\s|$)/g)];
  if (entries.length) {
    const nonzero = entries.filter(match => Number(match[2]) !== 0);
    return (nonzero.find(match => nodes.some(node => stepName(node) === match[1] && failedNode(node))) ?? nonzero[0])?.[1];
  }
  if (safe(value, 120) && !/[\r\n]/.test(value)) return value;
}

function attemptStatus(run, runId) {
  if (!directory(run, { missing: true })) return;
  const attempts = readdirSync(run, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && /^(a_\d{8}_\d{6}_\d{3}Z?_|attempt_)/.test(entry.name))
    .map(entry => entry.name).sort().reverse();
  const dir = attempts.length ? join(run, attempts[0]) : run;
  for (const name of ['status.jsonl', 'status.json']) {
    const content = maybe(() => tail(join(dir, name), 1024 * 1024));
    if (!content) continue;
    const status = maybe(() => JSON.parse(content)) ?? maybe(() => JSON.parse(content.trimEnd().split('\n').at(-1)));
    if (status?.dagRunId === runId && Array.isArray(status.nodes)) return status;
  }
}

// Read retained local snapshots without requiring the HTTP server. Skip unknown
// layouts rather than treating a missing log as evidence of non-recurrence.
function snapshot(store, dag, runId) {
  if (!store) return;
  const root = join(store, dag, 'dag-runs');
  if (!directory(root, { missing: true })) return;
  const matches = [];
  function visit(path, depth) {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (/^dag-run_\d{8}_\d{6}Z?_/.test(entry.name) && entry.name.replace(/^dag-run_\d{8}_\d{6}Z?_/, '') === runId) matches.push(join(path, entry.name));
      else if (depth < 3 && /^\d{2,4}$/.test(entry.name)) visit(join(path, entry.name), depth + 1);
    }
  }
  visit(root, 0);
  if (matches.length !== 1) return;
  return { run: matches[0], status: attemptStatus(matches[0], runId) };
}

function cause(root, status, preferred, gaps, seen = new Set()) {
  const nodes = status?.nodes ?? [];
  const node = nodes.find(item => stepName(item) === preferred && failedNode(item)) ??
    nodes.find(failedNode) ?? nodes.find(item => stepName(item) === preferred);
  if (!node) return;
  // Dagu keeps all child runs under the root's sub/ directory, even for
  // repeated actions. Follow this node's references, not unrelated handlers.
  for (const child of [...(node.children ?? []), ...(node.childrenRepeated ?? [])].reverse()) {
    if (!id(child.dagRunId) || seen.has(child.dagRunId)) continue;
    seen.add(child.dagRunId);
    const childStatus = maybe(() => attemptStatus(join(root, 'sub', child.dagRunId), child.dagRunId));
    if (!childStatus) gaps.push(`child run ${child.dagRunId}: missing Dagu status`);
    else if (childStatus.nodes.some(failedNode)) {
      return cause(root, childStatus, undefined, gaps, seen) ?? { node, status };
    }
  }
  return { node, status };
}

function diagnostics(state, dag, runId, store, reportedStage = undefined, rejected = false) {
  const dir = join(state, 'runs', runId);
  const ledger = maybe(() => readJson(join(dir, 'attempt-ledger.json')));
  const outcome = ledger?.result?.outcome;
  rejected ||= ['exhausted', 'blocked'].includes(outcome);
  const report = maybe(() => readJson(join(dir, 'harness-block.json')));
  const active = id(ledger?.active) ? join(dir, 'attempts', ledger.active) : undefined;
  const saved = maybe(() => snapshot(store, dag, runId));
  const status = saved?.status;
  const gaps = [];
  if (!status) gaps.push('missing Dagu run status');
  const preferred = handoffStage(reportedStage, status?.nodes ?? []);
  const ledgerStage = handoffStage(ledger?.result?.stage, []);
  const causal = cause(saved?.run, status, preferred, gaps);
  const node = causal?.node;
  const nodeStage = handoffStage(stepName(node), []);
  // Preserve explicit named stages (e.g. CI deadline (124)). Old handoffs
  // contain an exit-code map; for a failed child use its actual causal step.
  const stage = preferred && preferred === reportedStage ? preferred :
    node && failedNode(node) ? nodeStage ?? preferred : preferred ?? ledgerStage ?? nodeStage;
  const sources = [['step stderr', node?.stderr], ['step stdout', node?.stdout], ['step log', node?.log]];
  if (causal && causal.status !== status) sources.push(['child run log', causal.status.log]);
  sources.push(['run log', status?.log]);
  const logs = sources.filter(([, path]) => text(path) && isAbsolute(path)).map(([label, path]) => {
    const value = maybe(() => tail(path));
    if (value === undefined) gaps.push(`missing ${label}`);
    return value;
  });
  // Paths in candidate logs are data, never paths to open. Only Dagu's
  // recorder and the lane's own fixed artifact names supply log paths.
  const artifactStage = ledgerStage ?? stage;
  const artifact = /qa/.test(artifactStage) ? 'qa.log' : /deliver|CI deadline/.test(artifactStage) ? 'ci.log' :
    /experiment/.test(artifactStage) ? 'experiment.log' : 'gate.log';
  if (active) logs.unshift(...['diagnostics', artifact].map(name => maybe(() => tail(join(active, name)))));
  const excerpts = [...new Set([excerpt(node?.error), ...logs.map(excerpt)])].filter(Boolean).slice(0, 3);
  if (!excerpts.length && (node || failed(status?.status) || rejected)) gaps.push('missing usable failure logs');
  return { stage, excerpts, gaps,
    run: status && { runId, status: status.status, startedAt: status.startedAt, finishedAt: status.finishedAt },
    rejected, taskBlocked: outcome === 'blocked' || report?.kind === 'task' };
}

function readIssue(c) {
  if (!c.issue) return;
  const issue = issueView(c, 'number,title,body,state,url,labels');
  requireThat(issue?.url?.toLowerCase() === c.url && issue.number === Number(c.issue) &&
    ['OPEN', 'CLOSED'].includes(issue.state) && Array.isArray(issue.labels) &&
    issue.labels.every(label => text(label?.name)) && typeof issue.title === 'string' && typeof issue.body === 'string', 'Issue metadata is incomplete');
  return { state: issue.state, url: issue.url, title: excerpt(issue.title), body: evidenceText(issue.body),
    rootCause: issue.body.split('\n').some(line => /^<!-- (?:dag-rca-cause:[a-f0-9]{64}|workflow-kit-rca:https:\/\/github\.com\/[^ ]+|dag-rca-health:[\w-]+) -->\r?$/.test(line)),
    labels: issue.labels.map(label => label.name.toLowerCase()) };
}

const evidenceText = value => value.split(/\r?\n/).filter(line => safe(line, 2500)).join('\n').slice(0, 12000);

function collect(c) {
  const { attempts } = counter(c);
  const primary = maybe(() => history(c.dag, ['--limit', '20']));
  const store = maybe(() => dagu(['config']).match(/^DAG runs:[ \t]+([^\r\n]+)\r?$/m)?.[1]);
  const handoff = maybe(() => getHandoff(c));
  const logs = diagnostics(c.state, c.dag, c.runId, store, handoff?.stage, c.kind === 'delivery_escalation');
  const current = primary?.find(row => row.runId === c.runId) ?? logs.run;
  const stage = logs.stage ?? 'unknown';
  const issue = maybe(() => readIssue(c));
  const enrich = (rows, state, dag) => rows.map(row => {
    const { stage, excerpts, gaps, rejected } = diagnostics(state, dag, row.runId, store);
    return { ...row, stage, excerpts: excerpts.map(value => value.slice(-600)), gaps, rejected };
  });
  const compare = enrich((primary ?? []).filter(row => row.runId !== c.runId), c.state, c.dag);
  const siblings = {};
  const historyGaps = [];
  if (!compare.length) historyGaps.push(`${c.dag}: ${primary ? 'no comparison runs' : 'history unavailable'}`);
  if (!store) historyGaps.push('Dagu run store location unavailable');
  // Include every other registered lane DAG: the analyzer need not guess which
  // component is shared before seeing the evidence. Deduplicate .yaml/.yml.
  for (const dag of new Set(readdirSync(c.dags).filter(name => /\.ya?ml$/.test(name)).map(name => name.replace(/\.ya?ml$/, '')))) {
    if (!id(dag) || dag === c.dag) continue;
    const sibling = maybe(() => load(c.dags, dag));
    if (!sibling) {
      if (maybe(() => registration(c.dags, dag))) {
        historyGaps.push(`${dag}: lane configuration unavailable`);
      }
      continue;
    }
    const rows = maybe(() => history(dag, ['--limit', '20']));
    if (!rows?.length) historyGaps.push(`${dag}: ${rows ? 'no comparison runs' : 'history unavailable'}`);
    if (rows) siblings[dag] = enrich(rows, dag === `${sibling.config.name}-experiment` ? sibling.experimentState : sibling.state, dag);
  }
  const comparisons = [...compare, ...Object.values(siblings).flat()];
  const recent = row => {
    const time = Date.parse(row.startedAt), incident = Date.parse(current?.startedAt);
    return !Number.isFinite(time) || !Number.isFinite(incident) || time >= incident - 7 * 86400000;
  };
  const signatures = new Set(logs.excerpts.join('\n').split('\n').filter(line => line.length >= 12));
  const recurrence = comparisons.some(row => recent(row) && row.excerpts.join('\n').split('\n').some(line => signatures.has(line)));
  // The failure handler may enqueue before Dagu flips the root status. The
  // recorded handoff establishes the incident; guards recheck drain before writes.
  const missingIncident = [];
  if (!handoff) missingIncident.push('incident handoff missing or unreadable');
  const detail = excerpt(handoff?.detail);
  if (!current && !(logs.taskBlocked && detail)) missingIncident.push('incident run not retained or unreadable');
  if (!logs.excerpts.length && !(logs.taskBlocked && detail)) missingIncident.push('no usable incident log excerpts');
  if (stage === 'unknown') missingIncident.push('failing stage unavailable');
  const incidentGaps = [...logs.gaps];
  if (c.issue && !issue) incidentGaps.push('affected issue metadata unavailable from GitHub');
  const repositoryRules = logs.taskBlocked ? Object.fromEntries(['AGENTS.md', 'docs/constraints.md'].flatMap(path => {
    const value = maybe(() => readFile(join(c.config.root, path)));
    return value ? [[path, evidenceText(value)]] : [];
  })) : undefined;
  const missingEvidenceFailure = missingIncident.length > 0 && !logs.taskBlocked && attempts < c.max && !issue?.rootCause;
  const knownCauses = (maybe(() => readdirSync(c.queue)) ?? []).filter(name => /^cause-[a-f0-9]{64}\.json$/.test(name)).slice(-100)
    .flatMap(name => {
      const cause = maybe(() => readJson(join(c.queue, name)));
      return cause?.owner && cause?.cause ? [{ owner: cause.owner, key: cause.cause, summary: cause.summary }] : [];
    });
  return { identity: c.identity, repository: c.config.repo, knownCauses, attempts, max: c.max, issue, current, stage, excerpts: logs.excerpts,
    detail, history: compare, siblings, historyGaps, incidentGaps, repositoryRules,
    releasable: handoff?.releasable === true,
    missingIncident, missingEvidenceFailure, recurrence, taskBlocked: logs.taskBlocked };
}

function getHandoff(c) {
  const dir = join(c.state, 'runs', c.runId);
  if (!directory(dir, { missing: true })) return;
  const data = readJson(join(dir, `rca-${c.kind}.json`));
  if (data?.dag === c.dag && data.runId === c.runId && data.issue === (c.issue || undefined)) return data;
}

function counter(c) {
  if (!c.issue || !directory(dirname(c.counter), { missing: true })) return { attempts: 0, events: {} };
  const record = readJson(c.counter) ?? { attempts: 0, events: {} };
  requireThat(Number.isSafeInteger(record.attempts) && record.attempts >= 0 && record.events &&
    Object.keys(record.events).length === record.attempts, 'Invalid durable RCA counter');
  return record;
}

function dependencyGraph(c) {
  const nodes = new Map();
  const visiting = new Set();
  function visit(url) {
    requireThat(!visiting.has(url), 'RCA dependency cycle');
    if (nodes.has(url)) return nodes.get(url);
    requireThat(nodes.size < 100, 'RCA dependency graph exceeds read budget');
    const match = issuePattern.exec(url);
    requireThat(match, 'Invalid dependency URL');
    const [owner, repo] = match[1].split('/');
    const query = `query($owner:String!, $repo:String!, $number:Int!) {
      repository(owner:$owner,name:$repo) { issue(number:$number) {
        url state body blockedBy(first:100) { totalCount pageInfo { hasNextPage } nodes { url } }
        issueFieldValues(first:100) { totalCount pageInfo { hasNextPage } nodes {
          __typename ... on IssueFieldSingleSelectValue { name field { ... on IssueFieldSingleSelect { name } } }
        } }
      } }
    }`;
    const response = json(gh(c, ['api', 'graphql', '--hostname', 'github.com', '-f', `query=${query}`,
      '-f', `owner=${owner}`, '-f', `repo=${repo}`, '-F', `number=${match[2]}`]));
    const node = response?.data?.repository?.issue;
    const complete = conn => conn?.pageInfo?.hasNextPage === false && Array.isArray(conn.nodes) && conn.nodes.length === conn.totalCount;
    requireThat((response?.errors === undefined || (Array.isArray(response.errors) && !response.errors.length)) &&
      node?.url?.toLowerCase() === url && ['OPEN', 'CLOSED'].includes(node.state) &&
      complete(node.blockedBy), 'Incomplete RCA dependency graph');
    visiting.add(url);
    nodes.set(url, node);
    node.children = node.blockedBy.nodes.map(child => visit(child?.url?.toLowerCase()));
    visiting.delete(url);
    return node;
  }
  return visit;
}

const operatorHold = c => lstat(join(c.state, 'rca', 'holds', `${c.issue}.json`));
const blocked = issue => issue.labels.includes('blocked');
const patchLabel = (c, operation) => gh(c, ['issue', 'edit', c.url, `--${operation}-label=blocked`]);

function drained(c) {
  // A running/queued run with no explicit issue can still select this issue.
  // Conservatively wait for an idle primary DAG, plus the reservation read-back.
  return !lstat(join(c.state, 'reservations', c.issue)) && [...new Set([c.dag, c.config.name])].every(dag =>
    maybe(() => history(dag, ['--status', 'running,queued,waiting', '--limit', '1']))?.length === 0);
}

function blockedEvent(c) {
  const pages = json(gh(c, ['api', '--paginate', '--slurp', `repos/${c.config.repo}/issues/${c.issue}/events?per_page=100`]));
  requireThat(Array.isArray(pages) && pages.length && pages.every(Array.isArray), 'Cannot verify ownership of blocked label');
  const events = pages.flat().filter(event => ['labeled', 'unlabeled'].includes(event?.event) && event.label?.name?.toLowerCase() === 'blocked');
  requireThat(events.every(event => Number.isSafeInteger(event.id)), 'Malformed blocked label history');
  return events.sort((a, b) => b.id - a.id)[0];
}

function workflowHold(c, e, issue) {
  if (!blocked(issue) || !e.releasable || operatorHold(c)) return;
  const event = blockedEvent(c);
  const actor = json(gh(c, ['api', 'user']))?.login;
  // A removed and re-added label is a new hold, not the incident's hold.
  if (event?.event === 'labeled' && actor && event.actor?.login === actor && Number.isSafeInteger(event.id) &&
      Date.parse(event.created_at) >= Date.parse(e.current?.startedAt)) return event.id;
}

function release(c, job, save, issue) {
  if (!job.holdEvent || !blocked(issue) || operatorHold(c)) return true;
  const event = blockedEvent(c);
  if (event?.event !== 'labeled' || event.id !== job.holdEvent) return true;
  requireThat(!job.releaseClaimed, 'An earlier release of the blocked label could not be confirmed');
  job.releaseClaimed = true;
  save();
  // On a lost response, read back the label. Never repeat the mutation.
  try { patchLabel(c, 'remove'); } catch { /* Read back below. */ }
  const current = maybe(() => readIssue(c));
  if (!current) return false;
  requireThat(!blocked(current) || blockedEvent(c)?.id !== job.holdEvent, 'Release of the blocked label could not be confirmed');
  return true;
}

function verifiedOwner(c, owner) {
  const repo = json(gh(c, ['repo', 'view', `github.com/${owner}`, '--json', 'nameWithOwner,isArchived,isDisabled']));
  requireThat(repo?.nameWithOwner?.toLowerCase() === owner && repo.isArchived === false && repo.isDisabled === false,
    'Component owner repository could not be verified');
}

function causeIssue(c, v, prefix) {
  const owner = v.owner_repo.toLowerCase();
  const key = hash(`${owner}:${v.cause_key}`);
  const marker = `${markerPrefix}${key} -->`;
  const path = join(c.queue, `cause-${key}.json`);
  const claim = readJson(path);
  if (claim?.url) {
    requireThat(issuePattern.exec(claim.url)?.[1] === owner, 'Invalid root-cause claim');
    return { url: claim.url, marker };
  }
  // Do not use search indexing for a just-created issue. A lost write response
  // can recover the marked issue, but cannot authorize another creation.
  const pages = json(gh(c, ['api', '--paginate', '--slurp', `repos/${owner}/issues?state=all&per_page=100`]));
  requireThat(Array.isArray(pages) && pages.length && pages.every(Array.isArray), 'Cannot enumerate existing RCA issues');
  const matches = pages.flat().filter(issue => !issue?.pull_request && issue.body?.trimEnd().endsWith(marker));
  const url = matches[0]?.html_url?.toLowerCase();
  requireThat(matches.length <= 1 && (!matches.length || issuePattern.exec(url)?.[1] === owner), 'Root-cause issue identity is inconsistent');
  if (url) {
    requireThat(matches[0].state === 'closed' || Array.isArray(matches[0].labels) &&
      !matches[0].labels.some(label => label.name?.toLowerCase() === 'blocked'), 'Root-cause issue may still have a partial setup hold');
    return { url, marker };
  }
  requireThat(!claim, 'Root-cause creation was claimed but no matching issue is visible; inspect the previous write');
  const body = `${prefix}\n\n${v.ticket_body}\n\n${marker}`;
  requireThat(!issueShapeErrors(body).length && !/<!--|```/.test(v.ticket_body), 'Generated RCA ticket does not meet the issue shape');
  const identity = { owner, cause: v.cause_key, summary: v.summary };
  writeJson(path, identity);
  const created = maybe(() => checked(process.execPath, [issueCreate, '--repo', owner, `--title=${v.ticket_title}`, '--body-file', '-',
    '--priority', 'Urgent'], EXIT.transient, { input: body, stdio: ['pipe', 'pipe', 'inherit'] }).trim().toLowerCase());
  if (!created) return; // A later sweep can read back the marker, but not recreate.
  requireThat(issuePattern.exec(created)?.[1] === owner, 'RCA helper returned an unexpected issue URL');
  writeJson(path, { ...identity, url: created });
  return { url: created, marker };
}

function linkCause(c, job, save, issue, v, prefix) {
  const owner = v.owner_repo.toLowerCase();
  verifiedOwner(c, owner);
  // Validate the target's existing graph before making any Planning writes.
  dependencyGraph(c)(c.url);
  if (!job.holdChecked) {
    const previous = blockedEvent(c)?.id;
    job.holdEvent = workflowHold(c, job.evidence, issue);
    job.holdChecked = true;
    job.takeHold = !blocked(issue);
    save();
    if (job.takeHold) {
      patchLabel(c, 'add');
      const event = blockedEvent(c);
      const actor = json(gh(c, ['api', 'user']))?.login;
      requireThat(event?.event === 'labeled' && actor && event.actor?.login === actor && Number.isSafeInteger(event.id) && event.id !== previous,
        'Cannot confirm ownership of temporary blocked label');
      job.holdEvent = event.id;
      save();
    }
  }
  if (!drained(c)) return;
  requireThat(blocked(readIssue(c)), 'Affected issue lost its blocked hold before dependency setup');
  const cause = causeIssue(c, v, prefix);
  if (!cause) return;
  const { url, marker } = cause;
  const graph = dependencyGraph(c);
  const root = graph(url);
  const seen = new Set();
  function reachesTarget(node) {
    if (node.url.toLowerCase() === c.url) return true;
    if (seen.has(node)) return false;
    seen.add(node);
    return node.children.some(reachesTarget);
  }
  requireThat(!reachesTarget(root), 'RCA dependency would create a cycle');
  const fields = root.issueFieldValues;
  requireThat(root.body?.trimEnd().endsWith(marker) && fields?.pageInfo?.hasNextPage === false &&
    Array.isArray(fields.nodes) && fields.totalCount === fields.nodes.length &&
    fields.nodes.filter(field => field?.field?.name?.toLowerCase() === 'priority').map(field => field.name?.toLowerCase()).join(',') === 'urgent',
    'Root-cause issue does not have verified Urgent priority');
  if (!graph(c.url).children.some(child => child.url.toLowerCase() === url)) {
    requireThat(!job.linkClaimed, 'A previous dependency write could not be confirmed');
    // Recheck after GitHub reads and issue creation; keep the hold through the write.
    if (!drained(c)) return;
    requireThat(blocked(readIssue(c)), 'Affected issue lost its blocked hold before dependency setup');
    job.linkClaimed = true;
    save();
    try { gh(c, ['issue', 'edit', c.url, `--add-blocked-by=${url}`]); } catch { /* Reconcile by read-back. */ }
    requireThat(dependencyGraph(c)(c.url).children.some(child => child.url.toLowerCase() === url),
      'Native RCA dependency write could not be confirmed');
  }
  job.blocker = url;
  save();
  // Scheduled collect runs reconciliation before emitting its JSON output.
  console.error(`RCA linked ${c.url} as blocked by ${url}`);
}

function packet(c, e, v, reason) {
  const findings = v ? (v.recurrence || e?.recurrence ? 'Recurring' : 'No recurrence reported') : 'Not confirmed';
  const compared = `Compared ${e?.historyCount ?? e?.history?.length ?? 0} runs and ${e?.siblingCount ?? Object.keys(e?.siblings ?? {}).length} sibling DAGs.`;
  return `Decision Packet (${c.kind})\nClassification: ${v?.classification ?? 'ambiguous'}\n${v ? `Summary: ${v.summary}\n` : ''}Root cause: ${v?.root_cause ?? 'Not confirmed'}\n` +
    `Stage: ${e?.stage ?? 'unknown'}\nCausal excerpts:\n${e?.excerpts?.join('\n').slice(0, 1500) || 'Unavailable'}\n` +
    `Recurrence: ${findings}. ${compared}\nPrior RCA attempts: ${e?.attempts ?? 'unknown'}\n` +
    (e?.missingIncident?.length ? `Missing incident evidence: ${e.missingIncident.join('; ')}.\n` : '') +
    (e?.incidentGaps?.length ? `Incident evidence gaps: ${e.incidentGaps.join('; ')}.\n` : '') +
    `Recommended next action: ${reason}. Review the original run before retrying or changing Planning.\n${e?.detail ?? ''}`;
}

function direct(c, detail) {
  notifyRun(c, 'RCA decision required', detail, true, { required: true });
}

const healthRepo = 'pablontiv/a4s';
const healthMarker = '<!-- dag-rca-health:missing-incident-evidence -->';

function reportMissingEvidence(c, dags, e) {
  // GitHub search is eventually consistent. Enumerate open issues directly
  // under one host-local lock so a repeated run can see a just-created issue.
  const url = locked(join(dags, '.dag-rca-health.lock'), () => {
    const pages = json(gh(c, ['api', '--paginate', '--slurp', `repos/${healthRepo}/issues?state=open&per_page=100`]));
    requireThat(Array.isArray(pages) && pages.length > 0 && pages.every(Array.isArray), 'Could not enumerate open RCA health issues');
    const existing = pages.flat().find(issue => !issue.pull_request && issue.body?.includes(healthMarker));
    const body = `## Goal\n\nRestore automated RCA when incident evidence cannot be collected.\n\n` +
      `## Acceptance criteria\n\n- [ ] Replay the reported incident. Expected: RCA collects evidence and reaches analysis, or identifies the unavailable upstream evidence.\n\n` +
      `## Edge cases\n\nFirst observed: ${c.dag} run ${c.runId}. Missing: ${e.missingIncident.join('; ')}.\n\n${healthMarker}`;
    const result = existing?.html_url ?? gh(c, ['issue', 'create', '--repo', healthRepo, '--title',
      'fix(dag-rca): restore missing incident evidence', '--body-file', '-'],
      { input: body, stdio: ['pipe', 'pipe', 'inherit'] }).trim();
    requireThat(issuePattern.exec(result)?.[1].toLowerCase() === healthRepo, 'Unexpected RCA health issue URL');
    return result;
  });
  console.log(`RCA health issue: ${url}`);
}

const incidentKey = c => `${c.dag}:${c.runId}`;
const jobPath = c => join(c.queue, `job-${hash(`${c.url}:${incidentKey(c)}`)}.json`);

function advance(c, job, save) {
  const { action, evidence: e, verdict: v } = job;
  const issue = maybe(() => readIssue(c));
  if (!issue) return; // GitHub may be part of this outage. Keep the job pending.
  if (issue.state !== 'OPEN') return true;
  requireThat(!issue.rootCause, 'An RCA root-cause issue failed delivery');
  const prefix = `Automated RCA for Dagu run ${c.runId}, stage ${e.stage}.`;
  if (action === 'requeue') {
    if (!job.holdChecked) {
      const proof = maybe(() => ({ event: workflowHold(c, e, issue) }));
      if (!proof) return; // Do not escalate a failed read during the outage.
      job.holdEvent = proof.event;
      job.holdChecked = true;
      save();
    }
    return release(c, job, save, issue);
  }
  if (action === 'enroll_credential') {
    requireThat(!job.handoffClaimed, 'An earlier credential handoff could not be confirmed');
    job.handoffClaimed = true;
    save();
    notifyRun(c, 'RCA agent credential enrollment', `[dag-rca-agent]\n${c.url}\n${v.summary}\n${v.root_cause}\n` +
      'Enroll only the existing credential through the approved mechanism. No operator response is requested. ' +
      'Do not request, print, copy into chat, or disclose the token. Do not create a credential or widen its permissions. ' +
      'Verify enrollment and use the normal lane retry path; preserve operator holds. If enrollment actually needs creation or wider permissions, report that decision without requesting a token.',
    false, { required: true });
    return true;
  }
  if (action === 'issue_hygiene') {
    if (!drained(c)) return;
    if (!job.holdChecked) {
      job.holdEvent = workflowHold(c, e, issue);
      job.holdChecked = true;
      save();
    }
    const result = requestRcaHygiene(c, `${v.summary}\n${v.root_cause}`);
    requireThat(result !== 'keep', 'Issue hygiene could not reconcile the criteria without changing scope or rules');
    if (result !== 'edit') return;
    return release(c, job, save, issue);
  }
  if (!job.blocker) {
    linkCause(c, job, save, issue, v, prefix);
    if (!job.blocker) return;
  }
  const blocker = maybe(() => dependencyGraph(c)(job.blocker));
  if (blocker?.state !== 'CLOSED') return;
  return release(c, job, save, readIssue(c));
}

function processJob(c, job) {
  if (job.done) return;
  const save = () => writeJson(jobPath(c), job);
  try {
    // Serialize with lane reservations/cleanup and hygiene writes. The GitHub
    // hold prevents new admissions; the queue/lease recheck protects old ones.
    directory(c.state, { create: true });
    if (!locked(c.state, () => advance(c, job, save), true)) return;
  } catch (error) {
    // Unknown write outcomes are not replayed. Alert once with the actionable
    // incident, keeping the original fault in the RCA run logs.
    job.done = true;
    save();
    console.error(`dag-rca: ${error.message}`);
    return direct(c, packet(c, job.evidence, job.verdict, 'RCA could not verify safe completion; inspect the RCA run and any partial writes'));
  }
  job.done = true;
  save();
}

// If the analyzer itself is down, do not turn a positively identified network
// outage into a T3 incident. Do not infer a transient from an exit code alone.
function outageVerdict(e) {
  if (e.taskBlocked || !e.excerpts?.some(log => /\b(?:EAI_AGAIN|ECONNRESET|ENETUNREACH)\b|\b(?:GitHub|provider|gateway)\b[^\n]*(?:DNS lookup failed|(?:HTTP|status(?: code)?)\s+(?:429|502|503|504)\b)/i.test(log))) return;
  return parseVerdict(JSON.stringify({ classification: 'transient', summary: 'Network or provider unavailable',
    root_cause: 'The originating infrastructure step logged a network or provider outage.', recurrence: Boolean(e.recurrence),
    owner_repo: null, cause_key: null, task_reason: null, ticket_title: '', ticket_body: '', confidence: 0.9 }));
}

function contextFor(dags, lane, dag, runId, issue, kind) {
  const laneData = load(dags, dag, lane);
  return { ...laneData, dags, dag, runId, issue, kind, queue: join(dags, '.dag-rca'),
    url: `https://github.com/${laneData.config.repo.toLowerCase()}/issues/${issue}`,
    counter: join(laneData.state, 'rca', 'attempts', `${lane}#${issue}.json`) };
}

function withQueue(queue, action) {
  directory(queue, { create: true });
  return locked(join(queue, 'jobs.lock'), action);
}

function apply(c, action, e, v) {
  return withQueue(c.queue, () => {
    const record = counter(c);
    const key = incidentKey(c);
    const path = jobPath(c);
    const pending = readJson(path);
    if (pending && record.events[key]?.job) return processJob(c, pending);
    if (record.events[key]?.done) return;
    if (record.events[key]) return direct(c, packet(c, e, v, 'An earlier action may have partially succeeded'));
    const planned = routeVerdict({ ...e, attempts: record.attempts }, v);
    if (planned.route !== action) return direct(c, packet(c, e, v, planned.reason));
    // Persist the job before the counter claim; no writes are made until both
    // exist. Reconciliation ignores orphan jobs from an interrupted claim.
    const evidence = { stage: e.stage, releasable: e.releasable, current: e.current, detail: e.detail,
      historyCount: e.history?.length, siblingCount: Object.keys(e.siblings ?? {}).length,
      excerpts: e.excerpts, recurrence: e.recurrence, attempts: record.attempts,
      missingIncident: e.missingIncident, incidentGaps: e.incidentGaps };
    const job = { action, evidence, verdict: v, lane: c.config.name, dag: c.dag, runId: c.runId, issue: c.issue, kind: c.kind };
    writeJson(path, job);
    record.attempts++;
    record.events[key] = { action, job: true };
    directory(dirname(c.counter), { create: true });
    writeJson(c.counter, record);
    return processJob(c, job);
  });
}

function reconcile(dags) {
  const queue = join(dags, '.dag-rca');
  withQueue(queue, () => {
    for (const name of readdirSync(queue).filter(name => /^job-[a-f0-9]{64}\.json$/.test(name))) {
      try {
        const job = readJson(join(queue, name));
        if (!job || job.done) continue;
        const c = contextFor(dags, job.lane, job.dag, job.runId, job.issue, job.kind);
        if (jobPath(c) === join(queue, name) && counter(c).events[incidentKey(c)]?.job) processJob(c, job);
      } catch (error) { console.error(`dag-rca reconciliation: ${error.message}`); }
    }
  });
}

export function rca(args) {
  const { values, positionals: [cmd, ...extra] } = options(args, { work: { type: 'string' } }, true);
  requireThat(['collect', 'plan', 'requeue', 'file-issue', 'issue-hygiene', 'enroll-credential', 'escalate-t3', 'fallback'].includes(cmd) && !extra.length, 'rca COMMAND [--work DIR]');
  const { LANE: lane, DAG: dag, RUN_ID: runId, ISSUE: issue = '', KIND: kind } = process.env;
  const dags = process.env.DAGU_DAGS_DIR || join(process.env.DAGU_HOME || join(process.env.HOME ?? '', '.dagu'), 'dags');
  const identity = [lane, dag, runId, issue, kind].join(':');
  const work = resolve(values.work ?? '.');
  if (![lane, dag, runId, issue, kind].some(Boolean)) {
    if (cmd === 'collect') {
      reconcile(dags);
      return emit({ analyze: 'no', missing: 'no', work, bin: kitBin });
    }
    if (cmd === 'plan') return emit({ route: 'noop' });
    if (cmd === 'fallback') return; // Scheduled reconciliation has no incident to alert on.
  }
  const valid = id(lane) && id(dag) && id(runId) && (!issue || positive.test(issue)) && kinds.includes(kind);
  const fallback = { config: { name: 'dag-rca', repo: id(lane) ? lane : 'unknown', root: fileURLToPath(new URL('../../../', import.meta.url)) },
    dag: id(dag) ? dag : 'unknown', runId: id(runId) ? runId : 'unknown', issue: undefined };
  if (cmd === 'fallback') {
    const resolved = valid && maybe(() => load(dags, dag, lane));
    const c = resolved ? { ...resolved, dag, runId, issue: issue || undefined, kind } : fallback;
    const handoff = resolved && maybe(() => getHandoff(c));
    const e = maybe(() => readJson(join(work, 'evidence.json')));
    const evidence = e?.identity === identity ? e : { detail: excerpt(handoff?.detail) };
    const saved = maybe(() => readJson(join(work, 'plan.json')));
    if (resolved && issue && kind === 'infrastructure' && !saved && evidence.identity === identity && !evidence.missingEvidenceFailure) {
      const context = contextFor(dags, lane, dag, runId, issue, kind);
      const verdict = outageVerdict(evidence);
      if (verdict && routeVerdict({ ...evidence, attempts: counter(context).attempts }, verdict).route === 'requeue') {
        return apply(context, 'requeue', evidence, verdict);
      }
    }
    try {
      return direct(c, packet({ kind: valid ? kind : 'unknown' }, evidence,
        saved?.identity === identity ? saved.verdict : undefined, `RCA workflow failed; inspect the RCA run and any partial writes (affected issue: ${valid && issue ? `#${issue}` : 'unknown'})`));
    } finally {
      if (resolved && evidence.missingEvidenceFailure) reportMissingEvidence(c, dags, evidence);
    }
  }
  requireThat(valid, 'Invalid RCA lane, DAG, run, issue, or kind');
  const c = { ...contextFor(dags, lane, dag, runId, issue, kind), identity };
  directory(work, { create: cmd === 'collect' });
  const evidence = join(work, 'evidence.json');
  const plan = join(work, 'plan.json');
  if (cmd === 'collect') {
    const e = collect(c);
    e.analyze = !e.missingIncident.length && e.attempts < c.max && !e.issue?.rootCause;
    writeJson(evidence, e);
    emit({ analyze: e.analyze ? 'yes' : 'no', missing: e.missingEvidenceFailure ? 'yes' : 'no', work, bin: kitBin });
    return;
  }
  const e = readJson(evidence);
  requireThat(e?.identity === identity, 'RCA evidence is missing or belongs to another event');
  e.attempts = counter(c).attempts;
  e.max = c.max;
  if (cmd === 'plan') {
    requireThat(!e.missingEvidenceFailure, `Missing incident evidence: ${e.missingIncident.join('; ')}`);
    const verdict = e.analyze === false || e.missingIncident.length ? undefined : parseVerdict(readFile(join(work, 'verdict.json'), 16384));
    const event = counter(c).events[incidentKey(c)];
    const result = { identity, verdict, ...(event?.job || event?.done ? { route: 'noop' } :
      !c.issue ? { route: 'escalate_t3', reason: 'No affected issue was recorded' } : routeVerdict(e, verdict)) };
    writeJson(plan, result);
    emit({ route: result.route });
    return;
  }
  const saved = readJson(plan);
  requireThat(saved?.identity === identity && saved.route === cmd.replaceAll('-', '_'), 'RCA action does not match the plan');
  if (cmd === 'escalate-t3') return direct(c, packet(c, e, saved.verdict, saved.reason));
  requireThat(c.issue && saved.verdict, 'RCA write requires an issue and a verdict');
  return apply(c, saved.route, e, parseVerdict(JSON.stringify(saved.verdict)));
}
