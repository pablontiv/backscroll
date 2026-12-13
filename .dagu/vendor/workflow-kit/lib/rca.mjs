import { constants, closeSync, fstatSync, openSync, readSync, readdirSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { commentOnce, gh, issueView, notifyRun } from './delivery.mjs';
import { unsafeText } from './experiment-report.mjs';
import { issueShapeErrors } from './issue-shape.mjs';
import { emit, json, readFile, readJson, writeJson } from './lane.mjs';
import { checked, directory, EXIT, identifier, locked, lstat, options, positive, repoSlug, requireThat, text } from './runtime.mjs';

const kinds = ['delivery_escalation', 'infrastructure'];
const classes = ['transient', 'systemic-pipeline', 'issue-local', 'rule-conflict', 'ambiguous'];
const verdictKeys = ['classification', 'summary', 'root_cause', 'recurrence', 'owner_repo', 'ticket_title', 'ticket_body', 'confidence'];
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
    safe(v.ticket_title, 120) && !v.ticket_title.includes('\n') && safe(v.ticket_body, ticketBodyLimit) &&
    Number.isFinite(v.confidence) && v.confidence >= 0 && v.confidence <= 1 &&
    (v.classification !== 'systemic-pipeline' || !v.owner_repo || (text(v.ticket_title) && text(v.ticket_body))),
  'Invalid RCA verdict contract', EXIT.malformed);
  return v;
}

export function routeVerdict(e, v) {
  const escalate = reason => ({ route: 'escalate_t3', reason });
  if (e.attempts >= e.max) return escalate('RCA attempt cap reached');
  if (!e.complete) return escalate('Required run, issue or history evidence is incomplete');
  if (e.taskBlocked) return escalate('The delivery agent reported a task block requiring human action');
  if (!v || v.confidence < 0.85) return escalate('Analysis confidence is insufficient');
  if (e.issue?.state !== 'OPEN') return escalate('Affected issue is not open');
  if (v.classification === 'transient') {
    if (v.recurrence || e.recurrence) return escalate('Failure is recurring');
    if (!e.releaseSafe || e.hasPrerequisites) return escalate('Issue has a hold or prerequisite that RCA cannot release');
    return { route: 'requeue', reason: 'Isolated transient failure' };
  }
  if (v.classification !== 'systemic-pipeline') return escalate(`Human decision required: ${v.classification}`);
  if (e.owner?.toLowerCase() !== v.owner_repo?.toLowerCase() || !e.owner || !e.ownerVerified) return escalate('Component ownership is not verified');
  if (!e.graphSafe) return escalate('Dependency graph is cyclic, incomplete, or needs human triage');
  if (!e.heldAndDrained) return escalate('Operator hold and drain have not been verified');
  return { route: 'file_issue', reason: 'Verified systemic pipeline defect' };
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
  const raw = parseEnv(readFile(join(laneDir, 'lane.env'), 65536));
  requireThat(id(raw.LANE_NAME) && (!lane || lane === raw.LANE_NAME) && text(raw.REPO_ROOT) && isAbsolute(raw.REPO_ROOT) &&
    realpathSync(raw.REPO_ROOT) === dirname(laneDir) && text(raw.GH_REPO) && repoSlug.test(raw.GH_REPO), 'Registered lane identity does not match lane.env');
  const cap = raw.RCA_MAX_ATTEMPTS ?? '2';
  requireThat(positive.test(cap) && Number(cap) <= 1000, 'Invalid RCA_MAX_ATTEMPTS');
  const state = resolve(raw.REPO_ROOT, raw.STATE_DIR ?? '.dagu/state');
  return { config: { name: raw.LANE_NAME, root: raw.REPO_ROOT, repo: raw.GH_REPO }, state, max: Number(cap), raw,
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

const failed = status => /^(failed|failure|error|aborted|cancelled)$/i.test(String(status));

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
  const rootRun = matches[0];
  const attempts = readdirSync(rootRun, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && entry.name.startsWith('attempt_')).map(entry => join(rootRun, entry.name)).sort().reverse();
  for (const dir of [...attempts.slice(0, 1), rootRun]) {
    for (const name of ['status.jsonl', 'status.json']) {
      const content = maybe(() => tail(join(dir, name), 1024 * 1024));
      if (!content) continue;
      const status = maybe(() => JSON.parse(content)) ?? maybe(() => JSON.parse(content.trimEnd().split('\n').at(-1)));
      if (status?.dagRunId === runId && Array.isArray(status.nodes)) return status;
    }
  }
}

function diagnostics(state, dag, runId, store, reportedStage = undefined) {
  const dir = join(state, 'runs', runId);
  const ledger = maybe(() => readJson(join(dir, 'attempt-ledger.json')));
  const active = id(ledger?.active) ? join(dir, 'attempts', ledger.active) : undefined;
  const status = maybe(() => snapshot(store, dag, runId));
  const node = status?.nodes.find(item => failed(item.statusLabel || item.status) || text(item.error));
  const candidate = reportedStage ?? ledger?.result?.stage ?? node?.step?.name ?? node?.name;
  const stage = safe(candidate, 120) && !candidate.includes('\n') ? candidate : undefined;
  const paths = [node?.stderr, node?.stdout, node?.log, status?.log].filter(path => text(path) && isAbsolute(path));
  // Paths in candidate logs are data, never paths to open. Only Dagu's
  // recorder and the lane's own fixed artifact names supply log paths.
  const artifact = /qa/.test(stage) ? 'qa.log' : /deliver|CI deadline/.test(stage) ? 'ci.log' :
    /experiment/.test(stage) ? 'experiment.log' : 'gate.log';
  if (active) paths.unshift(...['diagnostics', artifact].map(name => join(active, name)));
  const excerpts = [...new Set([excerpt(node?.error), ...paths.map(path => excerpt(maybe(() => tail(path))))])].filter(Boolean).slice(0, 3);
  return { stage, excerpts, rejected: ['exhausted', 'blocked'].includes(ledger?.result?.outcome), taskBlocked: ledger?.result?.outcome === 'blocked' };
}

function readIssue(c) {
  if (!c.issue) return;
  const issue = issueView(c, 'number,title,body,state,url,labels');
  requireThat(issue?.url?.toLowerCase() === c.url && issue.number === Number(c.issue) &&
    ['OPEN', 'CLOSED'].includes(issue.state) && Array.isArray(issue.labels) &&
    issue.labels.every(label => text(label?.name)) && typeof issue.title === 'string' && typeof issue.body === 'string', 'Issue metadata is incomplete');
  return { state: issue.state, url: issue.url, title: excerpt(issue.title), body: excerpt(issue.body), labels: issue.labels.map(label => label.name) };
}

function collect(c) {
  const { attempts } = counter(c);
  const primary = maybe(() => history(c.dag, ['--limit', '20']));
  const store = maybe(() => dagu(['config']).match(/^DAG runs:[ \t]+([^\r\n]+)\r?$/m)?.[1]);
  const current = primary?.find(row => row.runId === c.runId);
  const handoff = getHandoff(c);
  const logs = diagnostics(c.state, c.dag, c.runId, store, handoff?.stage === 'unknown' ? undefined : handoff?.stage);
  const stage = logs.stage ?? 'unknown';
  const issue = maybe(() => readIssue(c));
  const enrich = (rows, state, dag) => rows.map(row => {
    const log = diagnostics(state, dag, row.runId, store);
    return { ...row, ...log, excerpts: log.excerpts.map(value => value.slice(-600)) };
  });
  const compare = enrich((primary ?? []).filter(row => row.runId !== c.runId), c.state, c.dag);
  const siblings = {};
  let siblingGap = false;
  // Include every other registered lane DAG: the analyzer need not guess which
  // component is shared before seeing the evidence. Deduplicate .yaml/.yml.
  for (const dag of new Set(readdirSync(c.dags).filter(name => /\.ya?ml$/.test(name)).map(name => name.replace(/\.ya?ml$/, '')))) {
    if (!id(dag) || dag === c.dag) continue;
    const sibling = maybe(() => load(c.dags, dag));
    if (!sibling) {
      if (maybe(() => registration(c.dags, dag))) siblingGap = true;
      continue;
    }
    const rows = maybe(() => history(dag, ['--limit', '20']));
    if (!rows) siblingGap = true;
    else siblings[dag] = enrich(rows, dag === `${sibling.config.name}-experiment` ? sibling.experimentState : sibling.state, dag);
  }
  const comparisons = [...compare, ...Object.values(siblings).flat()];
  const missingLogs = comparisons.some(row => (failed(row.status) || row.rejected) && !row.excerpts.length);
  const recent = row => {
    const time = Date.parse(row.startedAt), incident = Date.parse(current?.startedAt);
    return !Number.isFinite(time) || !Number.isFinite(incident) || time >= incident - 7 * 86400000;
  };
  const signatures = new Set(logs.excerpts.join('\n').split('\n').filter(line => line.length >= 12));
  const recurrence = comparisons.some(row => recent(row) && row.excerpts.join('\n').split('\n').some(line => signatures.has(line)));
  // The failure handler may enqueue before Dagu flips the root status. The
  // recorded handoff establishes the incident; guards recheck drain before writes.
  const complete = Boolean(handoff && issue && current && compare.length &&
    logs.excerpts.length && stage !== 'unknown' && !siblingGap && !missingLogs);
  return { identity: c.identity, attempts, max: c.max, issue, current, stage, excerpts: logs.excerpts,
    detail: excerpt(handoff?.detail), history: compare, siblings, complete, recurrence, taskBlocked: logs.taskBlocked };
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
  const marker = `<!-- workflow-kit-rca:${c.url} -->`;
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
  const root = visit(c.url);
  const blockers = root.children.filter(node => node.state === 'OPEN');
  const reusable = blockers.filter(node => {
    const fields = node.issueFieldValues;
    return issuePattern.exec(node.url)?.[1].toLowerCase() === c.owner?.toLowerCase() && node.body?.endsWith(marker) &&
      fields?.pageInfo?.hasNextPage === false && Array.isArray(fields.nodes) && fields.totalCount === fields.nodes.length &&
      fields.nodes.filter(field => field?.field?.name === 'Priority').map(field => field.name).join(',') === 'Urgent';
  });
  return { hasPrerequisites: blockers.length > 0, graphSafe: blockers.length === 0 || (blockers.length === 1 && reusable.length === 1),
    existing: reusable.length === 1 ? reusable[0].url : undefined, marker };
}

function guards(c, e, v) {
  const issue = maybe(() => readIssue(c));
  const holdPath = join(c.state, 'rca', 'holds', `${c.issue}.json`);
  const hold = maybe(() => readJson(holdPath));
  const owner = c.raw[`RCA_OWNER_${String(e.stage).toUpperCase().replaceAll(/[^A-Z0-9]/g, '_')}`];
  const repo = owner && repoSlug.test(owner) && owner.toLowerCase() === v.owner_repo?.toLowerCase() &&
    maybe(() => json(gh(c, ['repo', 'view', `github.com/${owner}`, '--json', 'nameWithOwner,isArchived,isDisabled'])));
  const ownerVerified = Boolean(repo && repo.nameWithOwner?.toLowerCase() === owner.toLowerCase() &&
    repo.isArchived === false && repo.isDisabled === false);
  const graph = maybe(() => dependencyGraph({ ...c, owner }));
  const drained = () => {
    // The operator attests to exclusive admissions/Planning control; the
    // local Dagu read-back additionally rejects queued or active lane work.
    const active = maybe(() => history(c.dag, ['--status', 'running,queued,waiting', '--limit', '1']));
    return active?.length === 0;
  };
  const blocked = issue?.labels.includes('blocked');
  const heldAndDrained = Boolean(blocked && hold?.run_id === c.runId && hold?.issue_url?.toLowerCase() === c.url && drained());
  const releaseSafe = Boolean(graph && issue && !issue.labels.some(label => ['deferred', 'experiment'].includes(label)) &&
    // A timed-out CI check may leave a remote PR or a partially finished merge.
    e.stage !== 'CI deadline (124)' && !lstat(holdPath) && (!blocked || getHandoff(c)?.releasable === true) && drained());
  return { ...e, ...graph, issue, attempts: counter(c).attempts, max: c.max, owner, ownerVerified, heldAndDrained, releaseSafe };
}

function decision(c, e, v) {
  const preview = routeVerdict(e, v);
  if (!v || e.attempts >= c.max || !e.complete || e.taskBlocked || v.confidence < 0.85 ||
      !['transient', 'systemic-pipeline'].includes(v.classification)) return preview;
  return routeVerdict(guards(c, e, v), v);
}

function packet(c, e, v, reason) {
  const findings = v ? (v.recurrence || e?.recurrence ? 'Recurring' : 'No recurrence reported') : 'Not confirmed';
  const compared = `Compared ${e?.history?.length ?? 0} runs and ${Object.keys(e?.siblings ?? {}).length} sibling DAGs.`;
  return `Decision Packet (${c.kind})\nClassification: ${v?.classification ?? 'ambiguous'}\n${v ? `Summary: ${v.summary}\n` : ''}Root cause: ${v?.root_cause ?? 'Not confirmed'}\n` +
    `Stage: ${e?.stage ?? 'unknown'}\nCausal excerpts:\n${e?.excerpts?.join('\n').slice(0, 1500) || 'Unavailable'}\n` +
    `Recurrence: ${findings}. ${compared}\nPrior RCA attempts: ${e?.attempts ?? 'unknown'}\n` +
    `Recommended next action: ${reason}. Review the original run before retrying or changing Planning.\n${e?.detail ?? ''}`;
}

function direct(c, detail) {
  requireThat(notifyRun(c, 'RCA decision required', detail, true), 'Could not notify T3 of the affected run', EXIT.transient);
}

function apply(c, action, e, v) {
  directory(dirname(c.counter), { create: true });
  return locked(`${c.counter}.lock`, () => {
    const record = counter(c);
    // One incident per originating DAG run, including overlapping reports
    // from the CI deadline step and the root failure handler.
    const key = `${c.dag}:${c.runId}`;
    if (record.events[key]?.done) return;
    if (record.events[key]) return direct(c, packet(c, { ...e, attempts: record.attempts }, v, 'An earlier action may have partially succeeded'));
    const fresh = guards(c, e, v);
    const planned = routeVerdict(fresh, v);
    if (planned.route !== action) return direct(c, packet(c, fresh, v, planned.reason));
    const prefix = `Automated RCA for Dagu run ${c.runId}, stage ${e.stage}.`;
    let ticketBody;
    if (action === 'file_issue' && !fresh.existing) {
      ticketBody = `${prefix}\n\n${v.ticket_body}\n\n${fresh.marker}`;
      if (issueShapeErrors(ticketBody).length) {
        return direct(c, packet(c, fresh, v, 'The generated ticket does not meet the issue shape or length limit'));
      }
    }
    // Claim before remote writes: a crash or lost response must not bypass the
    // cap or cause a blind retry of a partially completed Planning mutation.
    record.attempts++;
    record.events[key] = { action, done: false };
    writeJson(c.counter, record);
    if (action === 'requeue') {
      commentOnce(c, 'rca-requeue', `${prefix} Isolated transient failure; returning the issue to normal selection. RCA attempt ${record.attempts}/${c.max}.`);
      if (fresh.issue.labels.includes('blocked')) gh(c, ['issue', 'edit', c.issue, '--repo', c.config.repo, '--remove-label', 'blocked']);
    } else {
      let url = fresh.existing;
      if (!url) {
        // Using stdin avoids argument interpretation and leaves no draft in a
        // lane worktree. The existing helper handles Planning verification.
        url = checked(process.execPath, [issueCreate, '--repo', fresh.owner, `--title=${v.ticket_title}`, '--body-file', '-',
          '--priority', 'Urgent', '--blocking', c.url], EXIT.transient, { input: ticketBody, stdio: ['pipe', 'pipe', 'inherit'] }).trim();
        requireThat(issuePattern.exec(url)?.[1].toLowerCase() === fresh.owner.toLowerCase(), 'RCA helper returned an unexpected issue URL');
      }
      commentOnce(c, 'rca-file-issue', `${prefix} Urgent root-cause issue: ${url}. The existing hold is unchanged. RCA attempt ${record.attempts}/${c.max}.`);
    }
    record.events[key].done = true;
    writeJson(c.counter, record);
  });
}

export function rca(args) {
  const { values, positionals: [cmd, ...extra] } = options(args, { work: { type: 'string' } }, true);
  requireThat(['collect', 'plan', 'requeue', 'file-issue', 'escalate-t3', 'fallback'].includes(cmd) && !extra.length, 'rca COMMAND [--work DIR]');
  const { LANE: lane, DAG: dag, RUN_ID: runId, ISSUE: issue = '', KIND: kind } = process.env;
  const dags = process.env.DAGU_DAGS_DIR || join(process.env.DAGU_HOME || join(process.env.HOME ?? '', '.dagu'), 'dags');
  const identity = [lane, dag, runId, issue, kind].join(':');
  const work = resolve(values.work ?? '.');
  const valid = id(lane) && id(dag) && id(runId) && (!issue || positive.test(issue)) && kinds.includes(kind);
  const fallback = { config: { name: 'dag-rca', repo: id(lane) ? lane : 'unknown', root: fileURLToPath(new URL('../../../', import.meta.url)) },
    dag: id(dag) ? dag : 'unknown', runId: id(runId) ? runId : 'unknown', issue: undefined };
  if (cmd === 'fallback') {
    const resolved = valid && maybe(() => load(dags, dag, lane));
    const c = resolved ? { ...resolved, dag, runId, issue: issue || undefined, kind } : fallback;
    const handoff = resolved && maybe(() => getHandoff(c));
    const e = maybe(() => readJson(join(work, 'evidence.json')));
    const saved = maybe(() => readJson(join(work, 'plan.json')));
    return direct(c, packet({ kind: valid ? kind : 'unknown' }, e?.identity === identity ? e : { detail: excerpt(handoff?.detail) },
      saved?.identity === identity ? saved.verdict : undefined, `RCA workflow failed; inspect the RCA run and any partial writes (affected issue: ${valid && issue ? `#${issue}` : 'unknown'})`));
  }
  requireThat(valid, 'Invalid RCA lane, DAG, run, issue, or kind');
  const laneData = load(dags, dag, lane);
  const c = { ...laneData, dags, dag, runId, issue, kind, identity, work,
    url: `https://github.com/${laneData.config.repo.toLowerCase()}/issues/${issue}`,
    counter: join(laneData.state, 'rca', 'attempts', `${lane}#${issue}.json`) };
  directory(work, { create: cmd === 'collect' });
  const evidence = join(work, 'evidence.json');
  const plan = join(work, 'plan.json');
  if (cmd === 'collect') {
    const e = collect(c);
    writeJson(evidence, e);
    emit({ analyze: e.complete && !e.taskBlocked && e.attempts < e.max ? 'yes' : 'no', work, bin: kitBin });
    return;
  }
  const e = readJson(evidence);
  requireThat(e?.identity === identity, 'RCA evidence is missing or belongs to another event');
  e.attempts = counter(c).attempts;
  e.max = c.max;
  if (cmd === 'plan') {
    const verdict = e.complete && !e.taskBlocked && e.attempts < e.max ? parseVerdict(readFile(join(work, 'verdict.json'), 16384)) : undefined;
    const result = { identity, verdict, ...decision(c, e, verdict) };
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
