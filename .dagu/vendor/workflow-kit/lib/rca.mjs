import { createHash } from 'node:crypto';
import { writeFileSync, constants, closeSync, fstatSync, openSync, readSync, readdirSync, realpathSync, mkdtempSync, rmSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { commentOnce, gh, issueClose, issueView, confirmStop, deferRcaOutage, finishPostLand, notifyRun, planningStop,
  postLandHold, postLandPending, postLandRecordName } from './delivery.mjs';
import { dagu, remoteDagu } from './dagu.mjs';
import { isPayloadPath } from './distribution.mjs';
import { readReport, unsafeText } from './experiment-report.mjs';
import { acceptanceLines, issueShapeErrors, parseSections, postLandHostSetup } from './issue-shape.mjs';
import { upgradeLabel } from './kit-admission.mjs';
import { confirmedRcaHygiene, requestRcaHygiene, templateRolloutInput } from './issue-hygiene.mjs';
import { emit, json, loadLane, oid, readBytes, readFile, readJson, writeJson } from './lane.mjs';
import { admit, gateDir, LIMIT, hasKitPrerequisiteEvidence, markFixed, noticeAttempted, noticeRecorded, OPERATOR_REASONS, operatorReason,
  previewNotice, recordDeferredIncident, validateAttemptRecord } from './rca-gate.mjs';
import { recoveryAdmission, recoveryEvidencePath } from './rca-admission.mjs';
import { recoveryStatusNotice } from './notify.mjs';
import { missingFixGate, resolveFixGate, runFixGate } from './rca-fix-gate.mjs';
import { finishRcaWorkspace, latestRcaSnapshot, rcaEvidenceDir, rcaWorkPath, restoreRcaWorkspace, withRcaSnapshot } from './rca-workspace.mjs';
import { atomicWrite, checked, directory, EXIT, identifier, KitError, locked, lstat, options, pin, positive, repoSlug, requireThat, run, text } from './runtime.mjs';
import { independentReviewRoute, loadRouting, resolveEscalationRoute, resolveRoute } from './routing.mjs';
import { checkDecision, evidenceDigest, matchesEvidence } from './review.mjs';
import { kitSourceRepo } from './source-repository.mjs';
import { assessRetainedReview, checkReceipt, diagnoseOnce, diagnosisRejection, expectedDeferral, fableDiagnosis, incompleteDiagnosis, mergedReceipt, reconcileEffect, reconcileExclusionDigest, sameDeferral } from './recovery.mjs';
import { noticeText, recoveryRequest, relayRecoveryNotice, unrecorded } from './recovery-notice.mjs';
import { strandedIssues } from './stranded-exclusions.mjs';
import { activeRunFilter, activeRunLimit, activeRunStatus, isIdleServiceStatus } from './service-run.mjs';

const kinds = ['delivery_escalation', 'experiment_escalation', 'experiment_inconclusive', 'infrastructure'];
const analysisLimit = 2;
const reconciliationLimit = 3;
const externalNoticeThreshold = 3;
const classes = ['transient', 'systemic-pipeline', 'issue-local', 'rule-conflict', 'ambiguous', 'review-only'];
const taskReasons = ['criteria-conflict', 'credential-enrollment', 'design', 'rule-change', ...OPERATOR_REASONS];
const faults = ['candidate', 'owned', 'external', 'unknown'];
const verdictKeys = ['classification', 'fault', 'cause_issue', 'summary', 'root_cause', 'recurrence', 'owner_repo', 'cause_key', 'task_reason', 'ticket_title', 'ticket_body', 'confidence'];
const attemptKeys = ['change', 'replay'];
const optionalKeys = ['fix_applied', 'fix_branch', 'verify_cmd'];
const causeKey = /^[a-z0-9]+(?:[.:-][a-z0-9]+)*$/;
const hash = value => createHash('sha256').update(value).digest('hex');
const bodyDigest = body => hash(JSON.stringify(body));
const markerPrefix = '<!-- dag-rca-cause:';
const issuePattern = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/([1-9][0-9]*)$/i;
const kitBin = fileURLToPath(new URL('../bin', import.meta.url));
const kitCli = fileURLToPath(new URL('../cli.mjs', import.meta.url));
const issueCreate = fileURLToPath(new URL('../../factory/src/issue-create.mjs', import.meta.url));
// Leave room for the run prefix and dependency marker. Validate the full body before filing.
const ticketBodyLimit = 2000;
const id = value => text(value) && identifier.test(value);
const maybe = (action, fallback = undefined) => { try { return action(); } catch { return fallback; } };
const safe = (value, limit) => typeof value === 'string' && value.length <= limit && !unsafeText(value);
const excerpt = value => (value ?? '').split(/\r?\n/).map(line => line.trim()).filter(line => text(line) && safe(line, 400)).slice(-6).join('\n');

const validTicketTitle = title => safe(title, 120) && !title.includes('\n');
const validTicketBody = body => safe(body, ticketBodyLimit);
const hasValidTicket = v => text(v.ticket_title) && validTicketTitle(v.ticket_title) &&
  text(v.ticket_body) && validTicketBody(v.ticket_body) && !/<!--|```/.test(v.ticket_body) && !issueShapeErrors(v.ticket_body).length;

const hasFix = v => v?.fix_applied === true || (v?.classification === 'systemic-pipeline' && v.fix_branch);
const issueOwner = url => issuePattern.exec(url ?? '')?.[1].toLowerCase();

export function parseVerdict(source, evidence = {}, kind = undefined) {
  // The contract is a flat object. Count literal top-level keys as well as
  // parsed ones so JSON.parse cannot silently accept duplicate keys.
  const v = maybe(() => JSON.parse(source));
  const keys = [...source.matchAll(/"(?:[^"\\]|\\.)*"\s*:?/gs)].filter(match => match[0].endsWith(':'));
  requireThat(v && typeof v === 'object' && !Array.isArray(v) && keys.length === Object.keys(v).length &&
    verdictKeys.filter(key => !['owner_repo', 'cause_key'].includes(key)).every(key => Object.hasOwn(v, key)) &&
    Object.keys(v).every(key => [...verdictKeys, ...attemptKeys, ...optionalKeys].includes(key)) &&
    (v.fix_applied === undefined || typeof v.fix_applied === 'boolean') &&
    (v.fix_branch == null || id(v.fix_branch)) &&
    (v.verify_cmd == null || (text(v.verify_cmd) && v.verify_cmd.length <= 4000)) &&
    classes.includes(v.classification) && faults.includes(v.fault) && text(v.summary) && safe(v.summary, 400) &&
    text(v.root_cause) && safe(v.root_cause, 1200) && typeof v.recurrence === 'boolean' &&
    (v.owner_repo == null || (typeof v.owner_repo === 'string' && repoSlug.test(v.owner_repo))) &&
    (v.cause_key == null || (safe(v.cause_key, 120) && causeKey.test(v.cause_key))) &&
    (v.task_reason === null || taskReasons.includes(operatorReason(v.task_reason))) &&
    validTicketTitle(v.ticket_title) && validTicketBody(v.ticket_body) &&
    Number.isFinite(v.confidence) && v.confidence >= 0 && v.confidence <= 1,
  'Invalid RCA verdict contract', EXIT.malformed);
  for (const key of attemptKeys) {
    requireThat(text(v[key]) && safe(v[key], 1200),
      `Invalid RCA verdict contract: ${key} must be a non-empty public-safe string of at most 1200 characters`, EXIT.malformed);
  }
  // Without a candidate diff, an infrastructure failure is in the lane, not in
  // delivered code. An actionable cause in a repository that RCA already tracks
  // needs no operator decision. The checks below then apply as for any owned fault.
  if (kind === 'infrastructure' && !evidence.candidateDiff && v.fault === 'candidate' && v.task_reason === null &&
      v.owner_repo && Object.hasOwn(evidence.repositoryIssues ?? {}, v.owner_repo.toLowerCase()) && v.cause_key &&
      (hasValidTicket(v) || (hasFix(v) && v.ticket_title === '' && v.ticket_body === ''))) v.fault = 'owned';
  requireThat((v.fault !== 'owned' && v.classification !== 'systemic-pipeline') ||
    (v.ticket_title === '' && v.ticket_body === '') || hasValidTicket(v),
    'Invalid RCA verdict contract: provide both a non-empty ticket_title and a shape-valid ticket_body, or leave both empty', EXIT.malformed);
  requireThat(v.cause_issue === null || (v.fault === 'owned' && v.owner_repo && typeof v.cause_issue === 'string' &&
    issueOwner(v.cause_issue) === v.owner_repo?.toLowerCase() &&
    evidence.repositoryIssues?.[v.owner_repo.toLowerCase()]?.some(issue => issue.url.toLowerCase() === v.cause_issue.toLowerCase())),
  'Invalid RCA verdict contract: cause_issue must be a listed issue in owner_repo', EXIT.malformed);
  requireThat(v.fault !== 'owned' || (v.owner_repo && (hasFix(v) || v.cause_issue || (v.cause_key && hasValidTicket(v)))),
    'Invalid RCA verdict contract: an owned fault needs an owner and a fix, listed issue, or ticket with cause_key', EXIT.malformed);
  return v;
}

const escalate = reason => ({ route: 'escalate_t3', reason });
const failureLimit = 'Cause or issue reached the failure limit';

export function routeVerdict(e, v) {
  if (e.issue?.state === 'CLOSED') return { route: 'noop', reason: 'Affected issue is no longer open' };
  if (e.operatorDecision) return escalate('Resolve the recorded decision outside existing authority');
  const reason = operatorReason(v?.task_reason);
  if (reason === 'criteria-conflict') return { route: 'issue_hygiene', reason: 'Adapt criteria without changing repository rules' };
  if (hasKitPrerequisiteEvidence(e.operatorEvidence ?? observedEvidence(e))) {
    return escalate('Resolve the missing operator-staged workflow-kit prerequisites');
  }
  if (OPERATOR_REASONS.includes(reason) || ['design', 'rule-change'].includes(reason)) return escalate(reason);
  if (v?.fault === 'external') return e.taskBlocked ? escalate('Resolve the task block before retrying') :
    { route: 'requeue', reason: 'Retry at the normal dispatch interval' };
  if (v?.classification === 'review-only') return { route: 'rereview_retained', reason: 'Review retained experiment evidence' };
  if (v?.fault === 'unknown') return escalate('The cause or its ownership is not confirmed');
  if (reason === 'credential-enrollment') {
    return e.failureLimitReached ? escalate(failureLimit) :
      { route: 'requeue', reason: 'Retry existing credential enrollment through the lane' };
  }
  if (v?.fault === 'owned' && e.issue?.rootCause) {
    return escalate('An RCA cause issue was itself affected by an owned fault');
  }
  if (v?.fault === 'owned' && v.cause_issue && e.hasIssue !== false) {
    return { route: 'file_issue', reason: 'Check the matched cause issue before retrying delivery' };
  }
  if (!e.fixGateUnavailable && hasFix(v)) {
    return { route: 'fix_pr', reason: 'Independently review, land and replay the fix' };
  }
  if (v?.fault === 'owned' && e.hasIssue !== false && (v.cause_issue || hasValidTicket(v))) {
    return { route: 'file_issue', reason: 'Wait for the issue that fixes the owned fault' };
  }
  if (e.taskBlocked) return escalate('Resolve the task block before retrying');
  if (!(v?.fault === undefined && v?.classification === 'transient')) {
    return escalate(e.fixGateUnavailable ?? 'Resolve the unverified or unfixed failure before retrying');
  }
  return e.failureLimitReached ? escalate(failureLimit) :
    { route: 'requeue', reason: 'Retry the incident through its lane' };
}

function registration(dags, dag) {
  const files = ['yaml', 'yml'].map(ext => join(dags, `${dag}.${ext}`)).filter(path => lstat(path));
  requireThat(files.length === 1, 'DAG registration is missing or ambiguous');
  const registered = realpathSync(files[0]);
  requireThat(lstat(registered)?.isFile(), 'Expected a registered DAG file');
  return registered;
}
function load(dags, dag, lane) {
  const registered = registration(dags, dag);
  const factoryCanary = dag === 'dag-rca-canary' &&
    registered === fileURLToPath(new URL('../../factory/dags/dag-rca-canary.yaml', import.meta.url));
  const laneDir = dirname(factoryCanary ? registration(dags, 'a4s') : registered);
  const laneFile = join(laneDir, 'lane.env');
  if (!factoryCanary && (basename(laneDir) !== '.dagu' || !lstat(laneFile))) {
    requireThat(!lane || lane === dag, 'Unexpected lane for a DAG without lane.env');
    const root = git(dirname(registered), ['rev-parse', '--show-toplevel']);
    const remote = maybe(() => git(root, ['config', '--get', 'remote.origin.url']));
    const github = /^(?:https?:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i.exec(remote ?? '')?.[1];
    const base = maybe(() => git(root, ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD']))?.replace(/^refs\/remotes\/origin\//, '') ||
      git(root, ['branch', '--show-current']) || 'main';
    const repo = github ?? `local/${basename(root).replace(/[^\w.-]/g, '-')}-${hash(root).slice(0, 8)}`;
    const state = join(dags, '.dag-rca', 'dags', dag);
    return { config: { name: dag, root, repo, base }, state, experimentState: state };
  }
  const raw = parseEnv(readFile(laneFile, 65536));
  const checkout = dirname(laneDir);
  const clones = process.env.A4S_DISPATCH_CLONES;
  const clone = clones && dirname(checkout) === realpathSync(clones);
  requireThat(id(raw.LANE_NAME) && (!lane || lane === raw.LANE_NAME) && text(raw.REPO_ROOT) && isAbsolute(raw.REPO_ROOT) &&
    (clone || realpathSync(raw.REPO_ROOT) === checkout) && text(raw.GH_REPO) && repoSlug.test(raw.GH_REPO), 'Registered lane identity does not match lane.env');
  const root = clone ? checkout : raw.REPO_ROOT;
  const state = resolve(root, raw.STATE_DIR ?? '.dagu/state');
  return { config: { name: raw.LANE_NAME, root, repo: raw.GH_REPO, laneFile, base: raw.BASE ?? 'main' }, state,
    experimentState: resolve(root, raw.EXPERIMENT_STATE_DIR ?? join(state, 'experiment')) };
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
  const remote = !saved?.status && remoteDagu() && maybe(() => {
    const status = json(dagu(['status', dag, '--run-id', runId, '--format', 'json']));
    if (status?.name === dag && status.dagRunId === runId && Array.isArray(status.steps)) {
      // The CLI reports paths on the authority, not log contents. Do not
      // interpret those paths relative to the worker's filesystem.
      return { status: status.status, nodes: status.steps.map(({ name, status, error }) => ({ name, status, error })) };
    }
  });
  const status = saved?.status || remote || undefined;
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
  const artifacts = ['diagnostics', 'gate.log', 'qa.log', 'ci.log', 'experiment.log'];
  const retained = ['issue.json', 'acceptance-plan.json', 'experiment-evidence.json', 'experiment-evidence',
    'experiment.json', 'report.md', 'offline.log', 'review/flags.txt', 'review/offline.txt', 'review/report.md'];
  const logFiles = new Map();
  const add = (label, path) => {
    if (text(path) && isAbsolute(path) && lstat(path) && !logFiles.has(path)) logFiles.set(path, { label, path });
  };
  for (const [label, path] of sources) add(label, path);
  for (const base of [active, dir].filter(Boolean)) {
    for (const name of [...artifacts, ...retained]) add(name, join(base, name));
    add('session directory', join(base, 'sessions'));
  }
  const sessions = join(state, 'pi', runId);
  add('session directory', sessions);
  for (const session of maybe(() => readdirSync(sessions)) ?? []) {
    add(`session ${session}`, join(sessions, session));
    add(`session ${session} report`, join(sessions, session, 'report.md'));
  }
  const seen = new Set([runId]);
  function steps(record, prefix = '') {
    for (const item of record?.nodes ?? []) {
      for (const stream of ['stderr', 'stdout', 'log']) add(`${prefix}${stepName(item)} ${stream}`, item[stream]);
      for (const child of [...(item.children ?? []), ...(item.childrenRepeated ?? [])]) {
        if (!saved || !id(child.dagRunId) || seen.has(child.dagRunId)) continue;
        seen.add(child.dagRunId);
        const childStatus = maybe(() => attemptStatus(join(saved.run, 'sub', child.dagRunId), child.dagRunId));
        const label = `child ${child.dagRunId}`;
        add(`${label} run log`, childStatus?.log);
        steps(childStatus, `${label} `);
      }
    }
  }
  steps(status);
  if (active) logs.unshift(...artifacts.map(name => maybe(() => tail(join(active, name)))));
  const excerpts = [...new Set([excerpt(node?.error), ...logs.map(excerpt)])].filter(Boolean).slice(0, 3);
  if (!excerpts.length && (node || failed(status?.status) || rejected)) gaps.push('missing usable failure logs');
  const diff = active && join(active, 'diff.md');
  return { stage, excerpts, gaps, logFiles: [...logFiles.values()], candidateDiff: diff && lstat(diff) ? diff : undefined,
    run: status && { runId, status: status.status, startedAt: status.startedAt, finishedAt: status.finishedAt },
    rejected, taskBlocked: outcome === 'blocked' || report?.kind === 'task' };
}

function readIssue(c) {
  if (!c.issue) return;
  const issue = issueView(c, 'number,title,body,state,url,labels,updatedAt,stateReason');
  requireThat(issue?.url?.toLowerCase() === c.url && issue.number === Number(c.issue) &&
    ['OPEN', 'CLOSED'].includes(issue.state) && Array.isArray(issue.labels) &&
    issue.labels.every(label => text(label?.name)) && typeof issue.title === 'string' && typeof issue.body === 'string', 'Issue metadata is incomplete', EXIT.transient);
  return { state: issue.state, url: issue.url, title: excerpt(issue.title), body: evidenceText(issue.body),
    revision: hash(JSON.stringify([issue.title, issue.body, issue.updatedAt])),
    stateReason: issue.stateReason, updatedAt: issue.updatedAt,
    bodyDigest: bodyDigest(issue.body), rootCause: causeMarker(issue.body) || isCauseIssue(c, c.url),
    labels: issue.labels.map(label => label.name.toLowerCase()) };
}

const evidenceText = value => value.split(/\r?\n/).filter(line => safe(line, 2500)).join('\n').slice(0, 12000);
const causeMarker = body => /^<!-- (?:dag-rca-cause:[a-f0-9]{64}|workflow-kit-rca:https:\/\/github\.com\/[^ ]+|dag-rca-health:[\w-]+) -->\r?$/m.test(body);
const isCauseIssue = (c, url) => records(c).some(record => record.issueUrl === url || record.linkedIssue === url);

function repositoryIssueIndex(c, repositories) {
  const now = Date.now(), since = now - 86400000;
  const repositoryIssues = {}, issueIndexGaps = [];
  for (const repo of Object.keys(repositories).filter(repo => !repo.startsWith('local/'))) {
    const issues = maybe(() => ['state=open', `state=closed&since=${new Date(since).toISOString()}`].flatMap(query => {
      const pages = json(gh(c, ['api', '--paginate', '--slurp', `repos/${repo}/issues?${query}&per_page=100`]));
      requireThat(Array.isArray(pages) && pages.length && pages.every(Array.isArray), 'Incomplete RCA issue list');
      return pages.flat().filter(issue => !issue.pull_request && !issue.labels.some(label =>
        ['deferred', 'experiment'].includes(label.name.toLowerCase())) &&
        (issue.state === 'open' || (issue.state === 'closed' && Date.parse(issue.closed_at) >= since && Date.parse(issue.closed_at) <= now)))
        .map(issue => {
          requireThat(issueOwner(issue.html_url) === repo && Number.isSafeInteger(issue.number), 'Invalid RCA issue list entry');
          const goal = (issue.body ?? '').match(/^##[ \t]+Goal[ \t]*\r?\n([\s\S]*?)(?=^#{1,6}[ \t]|(?![\s\S]))/im)?.[1].trim() ?? '';
          return { number: issue.number, url: issue.html_url, state: issue.state.toUpperCase(), title: excerpt(issue.title), goal: evidenceText(goal) };
        });
    }));
    if (issues) repositoryIssues[repo] = [...new Map(issues.map(issue => [issue.number, issue])).values()];
    else issueIndexGaps.push(`${repo}: issue list unavailable`);
  }
  return { repositoryIssues, issueIndexGaps };
}

function writeEvidence(path, evidence) {
  // Leave room for the field name and indentation in Pi read's 50 KiB page.
  // JSON escaping can take up to six bytes per UTF-16 code unit.
  const maxStringBytes = 24 * 1024;
  const prefixLength = 4000;
  const limitString = (_key, value) => typeof value === 'string' && value.length > prefixLength &&
    Buffer.byteLength(JSON.stringify(value)) > maxStringBytes ? `${value.slice(0, prefixLength)}… [truncated]` : value;
  atomicWrite(path, `${JSON.stringify(evidence, limitString, 2)}\n`);
}

// This ordering is only a reading aid. It does not establish that a cause
// matches, or change the keys used by the planner and cause ledger.
function rankedCauses(e, dag) {
  const earlier = new Set(e.earlierAttempts.issue);
  const lines = new Set(observedEvidence(e).split('\n').filter(line => line.length >= 12));
  return e.knownCauses.map((cause, index) => {
    let rank = 0;
    for (const attempt of cause.attempts) {
      const evidence = attempt.check?.cause?.evidence;
      const sameSymptom = typeof evidence === 'string' && evidence.split('\n').some(line => lines.has(line));
      const sameStage = attempt.stage === e.stage;
      rank = Math.max(rank, (sameSymptom ? 8 : 0) + (earlier.has(attempt) ? 4 : 0) +
        (sameStage ? (attempt.dag === dag ? 2 : 1) : 0));
    }
    return { cause, index, rank };
  }).filter(({ rank }) => rank > 0).sort((a, b) => b.rank - a.rank || a.index - b.index);
}

function writeBrief(work, e, dag) {
  const bytes = value => Buffer.byteLength(JSON.stringify(value));
  const omitted = {};
  const preview = (field, value, limit) => {
    if (value == null || bytes(value) <= limit) return value;
    // A JSON string can use six bytes per UTF-16 code unit after escaping.
    const suffix = '… [truncated]';
    const max = Math.floor((limit - bytes(suffix)) / 6);
    omitted[field] = 'truncated';
    return `${value.slice(0, max)}${suffix}`;
  };
  const list = (field, items, limit, total = items.length) => {
    const selected = [];
    let size = 2; // JSON array brackets
    for (const item of items) {
      const next = bytes(item) + Number(selected.length > 0);
      if (size + next > limit) continue;
      selected.push(item);
      size += next;
    }
    if (selected.length < total) omitted[field] = total - selected.length;
    return selected;
  };
  const groups = ['missingIncident', 'incidentGaps', 'historyGaps', 'issueIndexGaps'];
  const evidencePointers = Object.fromEntries([
    ...groups, 'identity', 'repository', 'stage', 'detail', 'excerpts', 'knownCauses', 'logFiles',
    'owningRepo', 'workflowKitCli', 'issue', 'previousFix', 'repositoryRules', 'fixGateUnavailable',
    'repositoryIssues', 'history', 'siblings', 'registeredLanes', 'retainedReview',
  ].map(field => [field, `/${field}`]));
  evidencePointers.earlierAttempts = '/earlierAttempts/issue';
  const brief = {
    evidenceFile: 'evidence.json',
    evidencePointers,
    identity: preview('identity', e.identity, 600),
    repository: preview('repository', e.repository, 400),
    stage: e.stage,
    detail: preview('detail', e.detail, 1200),
    excerpts: e.excerpts.map((value, index) => preview(`excerpts/${index}`, value, 1800)),
    ...Object.fromEntries(groups.map(field => [field, list(field, e[field], 750)])),
    taskBlocked: e.taskBlocked,
    recurrence: e.recurrence,
    hasPreviousFix: Boolean(e.previousFix),
    hasRepositoryRules: Boolean(e.repositoryRules),
    fixGateUnavailable: preview('fixGateUnavailable', e.fixGateUnavailable ?? null, 600),
    knownCauses: list('knownCauses', rankedCauses(e, dag).map(({ cause, index }) => ({
      key: cause.key, owner: cause.owner, status: cause.status, summary: cause.summary,
      issueUrl: cause.issueUrl, pointer: `/knownCauses/${index}`,
    })), 6500, e.knownCauses.length),
    logFiles: list('logFiles', e.logFiles.map((file, index) => ({ ...file, pointer: `/logFiles/${index}` })), 2500),
    omitted,
  };
  // The section budgets leave room for the fixed keys, pointers and omission
  // counts within 25,000 bytes, including the newline. Keep this JSON compact.
  atomicWrite(join(work, 'brief.json'), `${JSON.stringify(brief)}\n`);
}

// Paged evidence has whitespace overhead; leave other JSON readers at their usual limit.
const readEvidence = path => lstat(path) ? json(readFile(path, 4 * 1024 * 1024)) : undefined;

function collect(c) {
  const primary = maybe(() => history(c.dag, ['--limit', '20']));
  const store = remoteDagu() ? undefined : maybe(() => dagu(['config']).match(/^DAG runs:[ \t]+([^\r\n]+)\r?$/m)?.[1]);
  const handoff = maybe(() => getHandoff(c)) ?? (c.dag === 'dag-rca-canary' ?
    { stage: 'verify_notice_limit', detail: 'The scheduled RCA notice canary failed' } : undefined);
  const handlerStage = !c.config.laneFile && handoff?.stage === 'failure';
  const logs = diagnostics(c.state, c.dag, c.runId, store, handlerStage ? undefined : handoff?.stage, c.kind === 'delivery_escalation');
  const current = primary?.find(row => row.runId === c.runId) ?? logs.run;
  const stage = logs.stage ?? (handlerStage ? handoff.stage : 'unknown');
  const issue = maybe(() => readIssue(c));
  const enrich = (rows, state, dag) => rows.map(row => {
    const { stage, excerpts, gaps, rejected } = diagnostics(state, dag, row.runId, store);
    return { ...row, stage, excerpts: excerpts.map(value => value.slice(-600)), gaps, rejected };
  });
  const compare = enrich((primary ?? []).filter(row => row.runId !== c.runId), c.state, c.dag);
  const siblings = {};
  const owningRepo = { name: c.config.name, repo: c.config.repo, root: c.config.root, base: c.config.base };
  const registeredLanes = c.config.laneFile ? { [c.config.name]: { repo: c.config.repo, root: c.config.root } } : {};
  const repositoryBases = { [c.config.repo.toLowerCase()]: c.config.base };
  const historyGaps = [];
  if (!compare.length) historyGaps.push(`${c.dag}: ${primary ? 'no comparison runs' : 'history unavailable'}`);
  if (!store) historyGaps.push(remoteDagu() ? 'Dagu run store is on the authority; using remote run status' : 'Dagu run store location unavailable');
  // Include every other registered lane DAG: the analyzer need not guess which
  // component is shared before seeing the evidence. Deduplicate .yaml/.yml.
  for (const dag of new Set(readdirSync(c.dags).filter(name => /\.ya?ml$/.test(name)).map(name => name.replace(/\.ya?ml$/, '')))) {
    if (!id(dag) || dag === c.dag) continue;
    const sibling = maybe(() => load(c.dags, dag));
    if (!sibling) {
      if (maybe(() => registration(c.dags, dag))) {
        historyGaps.push(`${dag}: repository configuration unavailable`);
      }
      continue;
    }
    if (sibling.config.laneFile) registeredLanes[sibling.config.name] = { repo: sibling.config.repo, root: sibling.config.root };
    repositoryBases[sibling.config.repo.toLowerCase()] = sibling.config.base;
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
  const knownCauses = records(c);
  const earlierAttempts = {
    issue: knownCauses.flatMap(cause => (cause.attempts ?? []).filter(attempt =>
      (c.url ? attempt.issueUrl?.toLowerCase() === c.url || (!attempt.issueUrl && attempt.issue === c.issue && attempt.dag === c.dag) :
        !attempt.issueUrl && !attempt.issue && attempt.dag === c.dag) &&
      attempt.incident !== incidentKey(c))),
  };
  return { identity: c.identity, workflowKitCli: kitCli, repository: c.config.repo, owningRepo, registeredLanes, repositoryBases,
    ...repositoryIssueIndex(c, repositoryBases), knownCauses, earlierAttempts, issue, current, stage, excerpts: logs.excerpts, logFiles: logs.logFiles,
    detail, handoffAt: handoff?.at, history: compare, siblings, historyGaps, incidentGaps, repositoryRules,
    candidateDiff: logs.candidateDiff,
    releasable: handoff?.releasable === true,
    missingIncident, recurrence, taskBlocked: logs.taskBlocked };
}

function getHandoff(c) {
  const dir = join(c.state, 'runs', c.runId);
  if (!directory(dir, { missing: true })) return;
  const data = readJson(join(dir, `rca-${c.kind}.json`));
  if (data?.dag === c.dag && data.runId === c.runId && data.issue === (c.issue || undefined)) return data;
}

class DependencyStop extends KitError {
  constructor(reason) {
    super(EXIT.reject, reason);
  }
}

function dependencyGraph(c, native = false) {
  const nodes = new Map();
  const visiting = new Set();
  function visit(url) {
    if (visiting.has(url)) {
      // A native criteria job gives inconsistent snapshots a bounded chance
      // to recover before entering the normal RCA stop path.
      requireThat(!native, 'RCA dependency cycle', EXIT.reject);
      throw new DependencyStop('RCA dependency cycle');
    }
    if (nodes.has(url)) return nodes.get(url);
    requireThat(nodes.size < 100, 'RCA dependency graph exceeds read budget');
    const match = issuePattern.exec(url);
    requireThat(match, 'Invalid dependency URL');
    const [owner, repo] = match[1].split('/');
    const query = `query($owner:String!, $repo:String!, $number:Int!) {
      repository(owner:$owner,name:$repo) { issue(number:$number) {
        url state closedAt body blockedBy(first:100) { totalCount pageInfo { hasNextPage } nodes { url ${native ? 'state' : ''} } }
        ${native ? `blocking(first:100) { totalCount pageInfo { hasNextPage } nodes { url state } }
        issueDependenciesSummary { blockedBy blocking }` : ''}
        issueFieldValues(first:100) { totalCount pageInfo { hasNextPage } nodes {
          __typename ... on IssueFieldSingleSelectValue { name field { ... on IssueFieldSingleSelect { name } } }
        } }
      } }
    }`;
    const response = json(gh(c, ['api', 'graphql', '--hostname', 'github.com', '-f', `query=${query}`,
      '-f', `owner=${owner}`, '-f', `repo=${repo}`, '-F', `number=${match[2]}`]));
    const node = response?.data?.repository?.issue;
    const complete = conn => conn?.pageInfo?.hasNextPage === false && Array.isArray(conn.nodes) && conn.nodes.length === conn.totalCount;
    requireThat(!native || !node?.url || node.url.toLowerCase() === url, 'RCA dependency endpoint identity does not match', EXIT.reject);
    requireThat((response?.errors === undefined || (Array.isArray(response.errors) && !response.errors.length)) &&
      node?.url?.toLowerCase() === url && ['OPEN', 'CLOSED'].includes(node.state) &&
      complete(node.blockedBy), 'Incomplete RCA dependency graph', native ? EXIT.transient : EXIT.usage);
    if (native) for (const direction of ['blockedBy', 'blocking']) {
      const links = node[direction];
      requireThat(complete(links) && links.nodes.every(link => issuePattern.test(link?.url) && ['OPEN', 'CLOSED'].includes(link.state)) &&
        new Set(links.nodes.map(link => link.url.toLowerCase())).size === links.totalCount &&
        node.issueDependenciesSummary?.[direction] === links.nodes.filter(link => link.state === 'OPEN').length,
      `Inconsistent native ${direction} links or open count`, EXIT.transient);
    }
    visiting.add(url);
    nodes.set(url, node);
    node.children = node.blockedBy.nodes.map(child => {
      const resolved = visit(child?.url?.toLowerCase());
      requireThat(!native || resolved.state === child.state, 'Native dependency state changed during readback', EXIT.transient);
      return resolved;
    });
    visiting.delete(url);
    return node;
  }
  return visit;
}

const manualOwnerHold = c => {
  const stop = postLandHold(c);
  return Boolean(stop && !stop.closed);
};
const operatorHold = c => [c.state, c.primaryState].some(state => lstat(join(state, 'rca', 'holds', `${c.issue}.json`))) ||
  manualOwnerHold(c);
const blocked = issue => issue.labels.includes('blocked');
const patchLabel = (c, operation) => gh(c, ['issue', 'edit', c.url, `--${operation}-label=blocked`]);

function reservedForAnotherIssue(c, runId, steps) {
  // Selection is not a reservation. Require an actual lease in the lane's
  // primary state, even when the incident is from an experiment.
  if (!['wait_for_issue', 'select_issue'].includes(steps[0]?.name) || steps[0].status !== 'succeeded' ||
    !steps.some(step => step?.name === 'reserve' && ['running', 'succeeded'].includes(step.status))) return false;
  const leases = join(c.primaryState, 'reservations');
  if (!directory(leases, { missing: true })) return false;
  const owned = readdirSync(leases).filter(issue => positive.test(issue) && readFile(join(leases, issue), 1024).trim() === runId);
  return owned.length === 1 && owned[0] !== c.issue;
}

function drained(c) {
  const unreserved = () => [c.state, c.primaryState].every(state => !lstat(join(state, 'reservations', c.issue)));
  // An idle or unrelated service run cannot mask a second active run.
  return maybe(() => unreserved() && [...new Set([c.dag, c.config.name])].every(dag => {
    const runs = history(dag, ['--status', activeRunFilter, '--limit', String(activeRunLimit)]);
    return runs.length < activeRunLimit && runs.every(({ runId, status }) => {
      if (status !== 'running') return false;
      const current = activeRunStatus(dag, { dagRunId: runId, status },
        id => json(dagu(['status', dag, '--run-id', id, '--format', 'json'])));
      return current && (isIdleServiceStatus(current) || reservedForAnotherIssue(c, runId, current.steps));
    });
  }) && unreserved()) === true;
}

function blockedEvents(c) {
  const pages = json(gh(c, ['api', '--paginate', '--slurp', `repos/${c.config.repo}/issues/${c.issue}/events?per_page=100`]));
  requireThat(Array.isArray(pages) && pages.length && pages.every(Array.isArray), 'Cannot read blocked label history');
  const events = pages.flat().filter(event => ['labeled', 'unlabeled'].includes(event?.event) && event.label?.name?.toLowerCase() === 'blocked');
  requireThat(events.every(event => Number.isSafeInteger(event.id)), 'Malformed blocked label history');
  return events;
}

const blockedEvent = c => blockedEvents(c).sort((a, b) => b.id - a.id)[0];

function incidentTime(c, e) {
  for (const read of [() => e?.handoffAt, () => maybe(() => getHandoff(c))?.at, () => e?.current?.finishedAt]) {
    const at = Date.parse(read());
    if (Number.isFinite(at)) return at;
  }
  const runs = maybe(() => history(c.dag, ['--run-id', c.runId]));
  return Date.parse(runs?.find(run => run.runId === c.runId)?.finishedAt);
}

function incidentReleased(c, at, events = blockedEvents(c)) {
  const removals = events.filter(event => event.event === 'unlabeled').map(event => Date.parse(event.created_at));
  requireThat(removals.every(Number.isFinite), 'Malformed blocked label removal history');
  // Missing incident time is not proof of release, but missing label history
  // must still leave the hold pending rather than allowing a blind write.
  // A subsequent hold belongs to a newer incident; it does not undo this release.
  return Number.isFinite(at) && removals.some(removedAt => removedAt > at);
}

function workflowHold(c, e, issue, until = NaN) {
  if (!blocked(issue) || !e.releasable || operatorHold(c)) return;
  const event = blockedEvent(c);
  const actor = json(gh(c, ['api', 'user']))?.login;
  // A removed and re-added label is a new hold, not the incident's hold.
  const startedAt = Date.parse(e.current?.startedAt);
  const handoffAt = Date.parse(e.handoffAt);
  const eventAt = Date.parse(event?.created_at);
  const fromIncident = !(eventAt > until) && (Number.isFinite(startedAt) ? eventAt >= startedAt :
    !Number.isFinite(handoffAt) || eventAt <= handoffAt);
  if (event?.event === 'labeled' && actor && event.actor?.login === actor && Number.isSafeInteger(event.id) && fromIncident) return event.id;
}

function release(c, job, save, issue, requireDrain = false, readback = readIssue) {
  if (!blocked(issue) || operatorHold(c)) return true;
  requireThat(!job.takeHold || job.holdEvent, 'Cannot confirm ownership of temporary blocked label');
  if (!job.holdEvent) return true;
  if (requireDrain && !drained(c)) return;
  const event = blockedEvent(c);
  requireThat(event?.event === 'labeled' && event.id >= job.holdEvent, 'Cannot confirm the live blocked label owner');
  if (event.id > job.holdEvent || operatorHold(c)) return true;
  requireThat(!job.releaseClaimed, 'An earlier release of the blocked label could not be confirmed');
  job.releaseClaimed = true;
  save();
  // On a lost response, read back the label. Never repeat the mutation.
  try { patchLabel(c, 'remove'); } catch { /* Read back below. */ }
  const current = maybe(() => readback(c));
  if (!current) return false;
  if (blocked(current) && !operatorHold(c)) {
    const latest = blockedEvent(c);
    requireThat(latest?.event === 'labeled' && latest.id > job.holdEvent, 'Release of the blocked label could not be confirmed');
  }
  return true;
}

function verifiedOwner(c, owner) {
  const repo = json(gh(c, ['repo', 'view', `github.com/${owner}`, '--json', 'nameWithOwner,isArchived']));
  requireThat(repo?.nameWithOwner?.toLowerCase() === owner && repo.isArchived === false,
    'Component owner repository could not be verified');
}

function causeIssue(c, job, claim, save, prefix, recurrence, v = job.verdict) {
  const { owner, key } = recurrence?.identity ?? job.cause;
  const stopIfResolved = () => { throw new DependencyStop(`The closed cause already had a recurrence fix: ${recurrence.url}`); };
  const marker = `${markerPrefix}${key} -->`;
  const existing = claim?.issueUrl ?? claim?.url;
  if (existing) {
    requireThat(issueOwner(existing) === owner, 'Invalid root-cause claim');
    if (v.fault !== 'owned' || dependencyGraph(c)(existing).state === 'OPEN') return { url: existing, marker };
    if (recurrence) stopIfResolved();
    delete claim.url;
    claim.issueUrl = null;
    claim.creationClaimed = false;
    save();
  }
  // Do not use search indexing for a just-created issue. A lost write response
  // can recover the marked issue, but cannot authorize another creation.
  const pages = json(gh(c, ['api', '--paginate', '--slurp', `repos/${owner}/issues?state=all&per_page=100`]));
  requireThat(Array.isArray(pages) && pages.length && pages.every(Array.isArray), 'Cannot enumerate existing RCA issues');
  const matches = pages.flat().filter(issue => !issue?.pull_request && issue.body?.trimEnd().endsWith(marker) &&
    (recurrence || v.fault !== 'owned' || issue.state === 'open'));
  const url = matches[0]?.html_url?.toLowerCase();
  requireThat(matches.length <= 1 && (!matches.length || issuePattern.exec(url)?.[1] === owner), 'Root-cause issue identity is inconsistent');
  if (url) {
    if (recurrence && matches[0].state === 'closed') stopIfResolved();
    requireThat(matches[0].state === 'closed' || Array.isArray(matches[0].labels) &&
      !matches[0].labels.some(label => label.name?.toLowerCase() === 'blocked'), 'Root-cause issue may still have a partial setup hold');
    claim.issueUrl = url;
    save();
    return { url, marker };
  }
  const ticket = hasValidTicket(v) ? { title: v.ticket_title, body: v.ticket_body } : recurrence && {
    title: 'Fix recurring delivery infrastructure fault',
    body: `## Goal\n\nResolve the recurring fault diagnosed in the cited run.\n\n## Acceptance criteria\n\n- [ ] Replay the checked failure against the original and corrected workflow. Expected: The original fault reproduces before the fix and the same check passes after it.`,
  };
  if (!ticket) throw new DependencyStop('No open cause issue or valid ticket was supplied');
  requireThat(!claim.creationClaimed, 'Root-cause creation was claimed but no matching issue is visible; inspect the previous write');
  const body = `${prefix}${recurrence ? `\nRecurrence of ${recurrence.url}` : ''}\n\n${ticket.body}\n\n${marker}`;
  requireThat(!issueShapeErrors(body).length, 'Generated RCA ticket does not meet the issue shape');
  claim.creationClaimed = true;
  save();
  const created = maybe(() => checked(process.execPath, [issueCreate, '--repo', owner, `--title=${ticket.title}`, '--body-file', '-',
    '--priority', 'Urgent'], EXIT.transient, { input: body, stdio: ['pipe', 'pipe', 'inherit'] }).trim().toLowerCase());
  if (!created) return; // A later sweep can read back the marker, but not recreate.
  requireThat(issuePattern.exec(created)?.[1] === owner, 'RCA helper returned an unexpected issue URL');
  claim.issueUrl = created;
  save();
  return { url: created, marker };
}

function kitCommitTime(dir) {
  const version = maybe(() => readFile(join(dir, 'vendor/workflow-kit/VERSION'), 128).trim());
  const sha = pin.exec(version ?? '')?.[1];
  if (!sha) return NaN;
  // Pins are A4S source commits, not commits in the affected repository.
  const a4sCheckout = fileURLToPath(new URL('../../../', import.meta.url));
  const stamp = maybe(() => checked('git', ['show', '-s', '--format=%ct', `${sha}^{commit}`], EXIT.unavailable,
    { cwd: a4sCheckout, stdio: ['ignore', 'pipe', 'ignore'] }).trim());
  return /^\d+$/.test(stamp ?? '') ? Number(stamp) * 1000 : NaN;
}

function causeDeliveryCommit(c, cause, closed) {
  const number = issuePattern.exec(cause.url)[2];
  const pages = json(gh(c, ['api', '--paginate', '--slurp', `repos/${kitSourceRepo}/issues/${number}/timeline?per_page=100`]));
  requireThat(Array.isArray(pages) && pages.length && pages.every(Array.isArray), 'Cannot read cause timeline', EXIT.transient);
  const timeline = pages.flat();
  const end = timeline.findLastIndex(event => event?.event === 'closed' && Date.parse(event.created_at) === closed);
  if (end < 0) return;
  const closure = timeline[end];
  if (oid.test(closure.commit_id)) return closure.commit_id;
  // Delivery posts its landed SHA before closing the issue explicitly, which
  // leaves commit_id empty. Use the closing actor's receipt from this cycle.
  const login = closure.actor?.login;
  if (!text(login)) return;
  for (let i = end - 1; i >= 0; i--) {
    const event = timeline[i];
    if (['closed', 'reopened'].includes(event?.event)) break;
    if (event?.event !== 'commented' || event.actor?.login !== login || typeof event.body !== 'string') continue;
    const delivery = /^Delivered to \S+ at ([a-f0-9]{40}) via Dagu run ([\w-]+)\.$/.exec(event.body.split(/\r?\n/, 1)[0]);
    if (delivery && event.body.trimEnd().endsWith(`<!-- workflow-kit:a4s:${delivery[2]}:delivered -->`)) return delivery[1];
  }
}

function changedKit(c, cause, closed) {
  const commit = causeDeliveryCommit(c, cause, closed);
  if (!commit) return false;
  const response = maybe(() => run('gh', ['api', '--paginate', '--slurp', `repos/${kitSourceRepo}/commits/${commit}?per_page=100`], {
    env: { ...process.env, GH_PROMPT_DISABLED: '1' }, stdio: ['ignore', 'pipe', 'pipe'],
  }));
  // A confirmed missing object is unavailable evidence, not an outage. Other
  // failed GitHub reads leave the incident pending for reconciliation.
  if (response?.status !== 0 && response?.stderr.toString('utf8').includes(`No commit found for SHA: ${commit} (HTTP 422)`)) return false;
  requireThat(response?.status === 0, 'Cannot read cause delivery commit from GitHub', EXIT.transient);
  const pages = json(response.stdout);
  requireThat(Array.isArray(pages) && pages.length && pages.every(page => page?.sha === commit),
    'Unexpected cause delivery commit response', EXIT.transient);
  return pages.some(page => Array.isArray(page.files) && page.files.some(file =>
    isPayloadPath(file?.filename) || isPayloadPath(file?.previous_filename)));
}

function pendingUpgrade(c, issue, cause) {
  if (issueOwner(cause.url) !== kitSourceRepo.toLowerCase() || issue.labels.includes(upgradeLabel)) return;
  const closed = Date.parse(cause.closedAt);
  if (!Number.isFinite(closed)) return;
  const used = kitCommitTime(join(c.state, 'runs', c.runId, 'dagu'));
  if (!(used < closed)) return; // Missing evidence is treated as installed.
  const current = kitCommitTime(dirname(c.config.laneFile));
  if (!(current < closed)) return;
  // No confirmed kit change (including unavailable delivery metadata) follows
  // the normal closed-cause path, which grants at most one retry per issue.
  if (!changedKit(c, cause, closed)) return;
  const pages = json(gh(c, ['api', '--paginate', '--slurp', `repos/${c.config.repo}/issues?state=open&labels=${upgradeLabel}&per_page=100`]));
  requireThat(Array.isArray(pages) && pages.length && pages.every(Array.isArray), 'Cannot list open kit upgrades', EXIT.transient);
  const upgrade = pages.flat().filter(row => !row.pull_request && row.state === 'open' &&
    issueOwner(row.html_url) === c.config.repo.toLowerCase() && row.html_url.toLowerCase() !== c.url &&
    Number.isSafeInteger(row.number)).sort((a, b) => a.number - b.number)[0];
  if (!upgrade) throw new DependencyStop(`The lane kit predates ${cause.url} and no open ${upgradeLabel} issue is available`);
  return { url: upgrade.html_url.toLowerCase(), upgrade: true };
}

function closedCause(c, job, save, issue, node, prefix, v) {
  const url = node.url.toLowerCase();
  if (/^Recurrence of https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/issues\/[1-9][0-9]*[ \t]*\r?$/im.test(node.body ?? '')) {
    throw new DependencyStop(`The fault returned after recurrence fix ${url}`);
  }
  const upgrade = pendingUpgrade(c, issue, node);
  if (upgrade) return upgrade;
  const owner = issueOwner(url);
  // One follow-up issue per closed cause, even when verdict keys differ or
  // multiple lanes hit the same defect. The dependency lock covers this state.
  const cause = `recurrence-of-issue-${issuePattern.exec(url)[2]}`;
  const identity = { owner, cause, key: hash(`recurrence:${url}`) };
  const { record, save: saveRecurrence } = causeState(c, identity);
  const retries = record.closedCauseRetries ??= {};
  const incident = incidentKey(c);
  if (!retries[c.url] || retries[c.url] === incident) {
    retries[c.url] = incident;
    saveRecurrence();
    job.closedCauseRetry = url;
    save();
    console.error(`RCA permits one retry of ${c.url} after ${url} closed`);
    return;
  }
  return causeIssue(c, job, record, saveRecurrence, prefix, { url, identity }, v);
}

function claimDependencyHold(c, job, save, issue, at) {
  if (!job.holdChecked) {
    const previous = blockedEvent(c)?.id;
    job.holdEvent = workflowHold(c, job.evidence, issue);
    if (incidentReleased(c, at)) return true;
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
}

function linkCause(c, job, save, issue, record, prefix, v, allowClosedRetry) {
  const { owner } = record;
  const at = incidentTime(c, job.evidence);
  if (incidentReleased(c, at)) return true;
  verifiedOwner(c, owner);
  if (v.fault === 'owned' && (issue.rootCause || isCauseIssue(c, c.url))) {
    throw new DependencyStop('An RCA cause issue was itself affected by an owned fault');
  }
  // Validate the target's existing graph before making any Planning writes.
  dependencyGraph(c)(c.url);
  if (claimDependencyHold(c, job, save, issue, at)) return true;
  if (!drained(c)) return;
  issue = readIssue(c);
  if (incidentReleased(c, at)) return true;
  requireThat(blocked(issue), 'Affected issue lost its blocked hold before dependency setup');
  const graph = dependencyGraph(c);
  graph(c.url); // Validate the affected issue and its dependencies before choosing a cause.
  const selected = [record.linkedIssue, v.cause_issue?.toLowerCase()].find(url => url && issueOwner(url) === owner);
  let cause = job.linkTarget;
  if (!cause) {
    const known = v.fault === 'owned' && (selected ?? record.issueUrl);
    const node = known ? graph(known) : undefined;
    if (node?.state === 'CLOSED') {
      if (!allowClosedRetry) throw new DependencyStop('The proposed cause is closed; no new closed-cause retry is authorized by diagnosis');
      cause = closedCause(c, job, save, issue, node, prefix, v);
    } else cause = selected ? { url: selected } : causeIssue(c, job, record, save, prefix, undefined, v);
  }
  if (!cause) return;
  const { url, marker } = cause;
  const root = graph(url);
  const seen = new Set();
  function reachesTarget(node) {
    if (node.url.toLowerCase() === c.url) return true;
    if (seen.has(node)) return false;
    seen.add(node);
    return node.children.some(reachesTarget);
  }
  if (reachesTarget(root)) throw new DependencyStop('RCA dependency would create a cycle');
  const fields = root.issueFieldValues;
  requireThat(!marker || (root.body?.trimEnd().endsWith(marker) && fields?.pageInfo?.hasNextPage === false &&
    Array.isArray(fields.nodes) && fields.totalCount === fields.nodes.length &&
    fields.nodes.filter(field => field?.field?.name?.toLowerCase() === 'priority').map(field => field.name?.toLowerCase()).join(',') === 'urgent'),
    'Root-cause issue does not have verified Urgent priority');
  const current = readIssue(c);
  if (incidentReleased(c, at)) return true;
  requireThat(current.state === 'OPEN' && blocked(current), 'Affected issue lost its blocked hold before dependency setup');
  if (!drained(c)) return;
  const identity = { issue: c.url, incident: incidentKey(c), cause: job.cause.key, target: url };
  const receipt = job.linkReceipt === undefined && job.linkClaimed ? identity : job.linkReceipt;
  reconcileEffect(identity, receipt, () => {
    const count = dependencyGraph(c)(c.url).children.filter(child => child.url.toLowerCase() === url).length;
    return count === 1 ? 'done' : count === 0 ? 'missing' : 'ambiguous';
  }, receipt => {
    job.linkTarget = cause;
    job.linkReceipt = receipt;
    save();
  }, () => gh(c, ['issue', 'edit', c.url, `--add-blocked-by=${url}`]));
  job.linkTarget = cause;
  job.linkReceipt = identity;
  job.blocker = url;
  if (!cause.upgrade) record.linkedIssue = url;
  save();
  // Scheduled collect runs reconciliation before emitting its JSON output.
  console.error(`RCA linked ${c.url} as blocked by ${url}`);
}

function packet(c, e, v, reason) {
  const findings = v ? (v.recurrence || e?.recurrence ? 'Recurring' : 'No recurrence reported') : 'Not confirmed';
  const compared = `Compared ${e?.historyCount ?? e?.history?.length ?? 0} runs and ${e?.siblingCount ?? Object.keys(e?.siblings ?? {}).length} sibling DAGs.`;
  return `Decision Packet (${c.kind})\nClassification: ${v?.classification ?? 'ambiguous'}\nFault: ${v?.fault ?? 'unknown'}\nSummary: ${v?.summary ?? reason}\nRoot cause: ${v?.root_cause ?? 'Not confirmed'}\n` +
    `Stage: ${e?.stage ?? 'unknown'}\nCausal excerpts:\n${e?.excerpts?.join('\n').slice(0, 1500) || 'Unavailable'}\n` +
    `Recurrence: ${findings}. ${compared}\nPrior RCA attempts: ${e?.attempts ?? 'unknown'}\n` +
    (e?.missingIncident?.length ? `Missing incident evidence: ${e.missingIncident.join('; ')}.\n` : '') +
    (e?.incidentGaps?.length ? `Incident evidence gaps: ${e.incidentGaps.join('; ')}.\n` : '') +
    `Recommended next action: ${reason}. Review the original run before retrying or changing Planning.\n${e?.detail ?? ''}`;
}

const incidentKey = c => `${c.dag}:${c.runId}${c.config.laneFile ? '' : `:${c.kind}`}`;
const jobPath = c => join(c.queue, `job-${hash(`${c.url}:${incidentKey(c)}`)}.json`);
const intakeKey = c => hash(`${c.dag}:${c.runId}:${c.kind}`);
const intakePath = c => join(c.queue, 'intake', `${intakeKey(c)}.json`);
const jobAttempt = (c, job) => job?.cause && causeState(c, job.cause).record.attempts.find(a => a.incident === incidentKey(c));
const recordedFix = (job, attempt) => job?.fixPr || attempt?.fixPr || attempt?.fixCommit || job?.prCreation;
const needsNewFix = (c, job, work) => job?.action === 'fix_pr' && !job.done && job.work !== work &&
  !recordedFix(job, jobAttempt(c, job));

function failedFixEvidence(c, job, work, artifacts = job?.work === work ? job?.artifacts : undefined) {
  const files = rcaEvidenceDir(work, artifacts);
  const saved = maybe(() => readJson(join(files, 'plan.json')));
  const planned = saved?.identity === c.identity && saved.route === 'fix_pr' ? saved : undefined;
  const pending = job?.action === 'fix_pr' && job.work === work && !job.done ? job : undefined;
  if (!planned && !pending) return;
  // A failed review may not have reached the workspace copy step.
  const qaFindings = maybe(() => {
    const current = artifacts && files === work ? join(artifacts, 'qa.txt') : undefined;
    return tail(current && lstat(current)?.isFile() ? current : join(files, 'qa.txt'), 8192).trim();
  });
  return {
    verdict: pending?.verdict ?? planned?.verdict,
    checkout: join(work, 'checkout'),
    artifacts,
    snapshot: latestRcaSnapshot(artifacts),
    error: jobAttempt(c, pending)?.error || planned?.failure || 'The earlier fix run failed before recording a PR',
    qaFindings: qaFindings || undefined,
    gateLogTail: maybe(() => tail(join(files, 'gate.log'), 8192))?.trim() || undefined,
  };
}

function criteriaInput(c, job) {
  // cause_issue is the explicit RCA verdict field validated against the
  // collected owner/issue index. Never use a candidate list or a prose URL.
  const v = job.verdict;
  return templateRolloutInput(c.url) ?? (v?.fault === 'owned' && v.cause_issue ? v.cause_issue.toLowerCase() : undefined);
}

function nativeCriteriaRecovery(c, job) {
  const v = job.verdict;
  return (job.action === 'issue_hygiene' || job.previousAction === 'issue_hygiene' || v?.classification === 'rule-conflict' ||
    operatorReason(v?.task_reason) === 'criteria-conflict') && criteriaInput(c, job);
}

function reconcileCriteriaInput(c, job, save, input) {
  const pending = (ok, reason) => requireThat(ok, reason, EXIT.transient);
  const owner = issueOwner(input);
  requireThat(owner && input !== c.url && (input === templateRolloutInput(c.url) || owner === job.verdict?.owner_repo?.toLowerCase()),
    'Criteria prerequisite is outside the confirmed RCA scope', EXIT.reject);
  const identity = { issue: c.url, incident: incidentKey(c), target: input };
  checkReceipt(identity, job.criteriaLink);
  const at = incidentTime(c, job.evidence);
  const superseded = incidentReleased(c, at);
  let current = readIssue(c);
  if (current.state === 'CLOSED') return true;
  verifiedOwner(c, owner);
  if (!superseded && claimDependencyHold(c, job, save, current, at)) return;
  const experiment = `${c.config.name}-experiment`;
  const registeredExperiment = ['yaml', 'yml'].some(ext => lstat(join(c.dags, `${experiment}.${ext}`)));
  if (registeredExperiment) registration(c.dags, experiment);
  const scope = { ...c, state: c.experimentState, dag: registeredExperiment ? experiment : c.dag };
  const quiet = () => drained(c) && (scope.state === c.state && scope.dag === c.dag || drained(scope));
  if (!quiet()) return;

  const observe = () => {
    const graph = dependencyGraph(c, true);
    const target = graph(c.url);
    const source = graph(input);
    pending(target.state === 'OPEN', 'Affected issue state changed during native dependency readback');
    requireThat(source.state === 'OPEN', 'Criteria prerequisite must be open', EXIT.reject);
    const seen = new Set();
    const reachesTarget = node => {
      if (node.url.toLowerCase() === c.url) return true;
      if (seen.has(node)) return false;
      seen.add(node);
      return node.children.some(reachesTarget);
    };
    requireThat(!reachesTarget(source), 'Criteria prerequisite would create a cycle', EXIT.reject);
    const forward = target.children.some(child => child.url.toLowerCase() === input);
    const reverse = source.blocking.nodes.find(link => link.url.toLowerCase() === c.url);
    pending(forward === Boolean(reverse) && (!reverse || reverse.state === target.state), 'Criteria prerequisite endpoints disagree');
    return forward ? 'done' : 'missing';
  };
  // A complete, agreeing absence on both endpoints permits one write per
  // sweep. A partial read throws before the helper can write or confirm.
  reconcileEffect(identity, job.criteriaLink, observe, receipt => {
    job.criteriaLink = receipt;
    save();
  }, () => {
    current = readIssue(c);
    pending(current.state === 'OPEN' && blocked(current) && !incidentReleased(c, at),
      'Affected issue lost its setup hold');
    requireThat(!job.takeHold || job.holdEvent, 'Cannot confirm ownership of temporary blocked label', EXIT.reject);
    pending(quiet(), 'Affected issue is no longer drained');
    gh(c, ['issue', 'edit', c.url, `--add-blocked-by=${input}`]);
  });
  current = readIssue(c);
  if (current.state === 'CLOSED') return true;
  if (!quiet()) return;
  pending(observe() === 'done', 'Native criteria prerequisite write could not be confirmed');
  if (superseded || operatorHold(scope)) return true;
  return release(c, job, save, current, true);
}

function advance(c, job, save, record, action = job.action, v = job.verdict, diagnosed = false, holdUntil = NaN) {
  const { evidence: e } = job;
  const issue = maybe(() => readIssue(c));
  if (!issue) return; // GitHub may be part of this outage. Keep the job pending.
  if (issue.state !== 'OPEN') return true;
  const prefix = `Automated RCA for Dagu run ${c.runId}, stage ${e.stage}.`;
  if (action === 'requeue') {
    if (!job.holdChecked) {
      const proof = maybe(() => ({ event: workflowHold(c, e, issue, holdUntil) }));
      if (!proof) return; // Do not escalate a failed read during the outage.
      job.holdEvent = proof.event;
      job.holdChecked = true;
      save();
    }
    return returnToDelivery(c, job, save, issue);
  }
  if (action === 'issue_hygiene') {
    const input = criteriaInput(c, job);
    if (input) {
      const reconcile = () => withDependencyLock(c.queue, () => reconcileCriteriaInput(c, job, save, input));
      // The caller holds primaryState. Match hygiene's lock order and exclude
      // a concurrent reservation in either lane while linking and releasing.
      if (c.experimentState === c.primaryState) return reconcile();
      directory(c.experimentState, { create: true });
      return locked(c.experimentState, reconcile, true);
    }
    if (!drained(c)) return;
    if (incidentReleased(c, incidentTime(c, e))) return true;
    if (!job.holdChecked) {
      job.holdEvent = workflowHold(c, e, issue);
      job.holdChecked = true;
      save();
    }
    const receipt = diagnosed ? job.recovery : job;
    const result = confirmedRcaHygiene(c, issue.bodyDigest, diagnosed) ? 'edit' :
      requestRcaHygiene(c, `${v.summary}\n${v.root_cause}`, receipt.hygieneRequested ? null : () => {
        receipt.hygieneRequested = true;
        save();
      }, diagnosed);
    requireThat(result !== 'keep', 'Issue hygiene could not reconcile the criteria without changing scope or rules');
    if (result !== 'edit') return;
    const current = readIssue(c);
    requireThat(current.state === 'OPEN' && confirmedRcaHygiene(c, current.bodyDigest, diagnosed),
      'Criteria edit receipt does not match the current issue', EXIT.reject);
    return release(c, job, save, current, true);
  }
  if (!job.blocker && !job.closedCauseRetry) {
    // Serialize graph checks and link writes across different causes and lanes.
    if (withDependencyLock(c.queue, () => linkCause(c, job, save, issue, record, prefix, v, !diagnosed))) return true;
    if (!job.blocker && !job.closedCauseRetry) return;
  }
  if (job.blocker) {
    const graph = dependencyGraph(c)(c.url);
    requireThat(graph.children.filter(child => child.url.toLowerCase() === job.blocker).length === 1,
      'Recorded cause link no longer matches GitHub', EXIT.reject);
  }
  return returnToDelivery(c, job, save, readIssue(c), true);
}

function contextFor(dags, lane, dag, runId, issue, kind) {
  const laneData = load(dags, dag, lane);
  const experiment = dag === `${laneData.config.name}-experiment` || kind.startsWith('experiment_');
  return { ...laneData, dags, dag, runId, issue, kind, experiment, gate: gateDir(dags), queue: join(dags, '.dag-rca'),
    primaryState: laneData.state, state: experiment ? laneData.experimentState : laneData.state,
    identity: [laneData.config.name, dag, runId, issue ?? '', kind].join(':'),
    url: issue ? `https://github.com/${laneData.config.repo.toLowerCase()}/issues/${issue}` : undefined };
}

export function withDependencyLock(queue, action) {
  directory(queue, { create: true });
  return locked(join(queue, 'dependencies.lock'), action);
}

// The registered factory uses these same RCA guards for its fixed Planning
// reconciliation. In particular it must not infer hold ownership from a label.
export const dependencyMaintenance = {
  context: (dags, lane, issue) => contextFor(dags, lane, lane, 'dispatch', issue, 'infrastructure'),
  registration, drained, blockedEvent, operatorHold, patchLabel, release, history,
};

function withQueue(queue, action) {
  directory(queue, { create: true });
  return locked(join(queue, 'jobs.lock'), action);
}

function withCause(c, cause, action, wait = true) {
  const path = join(c.queue, `cause-${cause.key}.lock`);
  if (wait) return locked(path, action);
  // Dispatch is best effort and can run while another RCA waits for hosted CI.
  const fd = openSync(path, constants.O_RDWR | constants.O_CREAT, 0o600);
  try {
    const { status } = run('flock', ['-n', '-E', '75', '3'], { stdio: ['ignore', 'ignore', 'inherit', fd] });
    if (status === 75) return;
    requireThat(status === 0, 'Could not lock the RCA cause', EXIT.transient);
    return action();
  } finally { closeSync(fd); }
}

function records(c) {
  return (maybe(() => readdirSync(c.queue)) ?? []).filter(name => /^cause-[a-f0-9]{64}\.json$/.test(name))
    .flatMap(name => {
      const record = maybe(() => readJson(join(c.queue, name)));
      return record?.owner && record?.cause ?
        [{ ...record, key: record.cause, issueUrl: record.issueUrl ?? record.url, attempts: record.attempts ?? [] }] : [];
    });
}

function causeIdentity(c, e, v) {
  const owner = v?.owner_repo?.toLowerCase() || c.config.repo.toLowerCase();
  const stage = String(e.stage ?? 'unknown').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'unknown';
  const cause = v?.cause_key || (v?.cause_issue ? `issue-${issuePattern.exec(v.cause_issue)[2]}` :
    `fallback-${c.issue || (c.config.laneFile ? 'unknown' : c.dag)}-${stage}`);
  return { owner, cause, key: hash(`${owner}:${cause}`) };
}

function causeState(c, identity) {
  const path = join(c.queue, `cause-${identity.key}.json`);
  const previous = readJson(path);
  const record = { owner: identity.owner, cause: identity.cause, summary: '', status: 'open',
    issueUrl: previous?.url ?? null, fixPr: null, fixCommit: null, verifiedAt: null, attempts: [], notified: false, ...previous };
  return { record, save: () => writeJson(path, record) };
}

function gateEvent(c, cause, e = {}, v = undefined) {
  return { repo: c.config.repo.toLowerCase(), causeRepo: cause?.owner, cause: cause?.cause,
    dag: c.dag, runId: c.runId, issue: c.issue ? Number(c.issue) : undefined,
    operatorReason: v?.task_reason, operatorEvidence: observedEvidence(e),
    retry: { lane: c.config.name, kind: c.kind } };
}

function resetFixedNotice(c, job, record, attempt) {
  if (attempt.gateReset) return;
  markFixed(c.gate, gateEvent(c, job.cause));
  attempt.gateReset = true;
  record.notified = false;
}

function observedEvidence(e) {
  return [...(e.excerpts ?? []), e.detail].filter(text).join('\n');
}

function checkedAttempt(e, v) {
  const evidence = observedEvidence(e);
  if (!v || !text(evidence)) return;
  const record = { cause: { evidence: `${v.root_cause}\n${evidence}` },
    change: v.change, replay: v.replay };
  return validateAttemptRecord(record).valid ? record : undefined;
}

function decision(c, e, v, cause, work) {
  const admission = v?.fault !== 'external' && checkedAttempt(e, v) && previewNotice(c.gate, gateEvent(c, cause, e, v));
  // Thread delivery is not evidence of exhausted recovery or authority to stop.
  const failureLimitReached = admission?.failures >= LIMIT;
  const hasIssue = Boolean(c.config.laneFile && c.issue);
  const issue = { ...e.issue, rootCause: e.issue?.rootCause || (c.url && isCauseIssue(c, c.url)) };
  const operatorDecision = recoveryAdmission(c)?.kind === 'operator';
  const planned = routeVerdict({ ...e, issue, hasIssue, failureLimitReached, operatorDecision, operatorEvidence: observedEvidence(e) }, v);
  if (!hasIssue && ['issue_hygiene', 'rereview_retained'].includes(planned.route)) {
    return escalate('No delivery lane issue for the requested recovery');
  }
  if (planned.route !== 'rereview_retained') return planned;

  try {
    const { report, ...candidate } = retainedReport(c, work);
    if (!['PASS', 'FAIL'].includes(candidate.outcome)) return escalate('No retained experiment candidate with a PASS or FAIL verdict');
    if (e.retainedReview?.reason) return escalate(e.retainedReview.reason);
    return { ...planned, retainedInput: candidate };
  } catch (error) {
    if (!(error instanceof KitError)) throw error;
    return escalate(error.message);
  }
}

function saveHistory(c, update) {
  const dir = join(c.queue, 'history');
  directory(dir, { create: true });
  const path = join(dir, `${c.runId}.json`);
  const history = readJson(path) ?? { runId: c.runId, incidents: {} };
  const key = `${c.dag}:${c.runId}:${c.kind}`;
  history.incidents[key] = { lane: c.config.name, dag: c.dag, runId: c.runId, issue: c.issue, kind: c.kind,
    ...history.incidents[key], ...update };
  writeJson(path, history);
}

// Count distinct incidents across lanes instead of charging the issue/cause
// gate. Keep each day's receipt so a failed notice can retry past midnight.
function externalOutageNotice(c, attempt) {
  const day = new Date(attempt.at).toISOString().slice(0, 10);
  const path = join(c.queue, `external-outage-${day}.json`);
  return locked(`${path}.lock`, () => {
    const daily = readJson(path) ?? { incidents: [], notified: false };
    if (daily.notified) return;
    const id = intakeKey(c);
    if (daily.incidents.length < externalNoticeThreshold && !daily.incidents.some(item => item.id === id)) {
      daily.incidents.push({ id, subject: c.url ?? c.dag, run: c.runId });
      writeJson(path, daily);
    }
    if (daily.incidents.length < externalNoticeThreshold) return;
    const stateFile = join(c.queue, `t3-thread-external-${day}`);
    const untrackedStartFile = `${stateFile}.untracked`;
    const subjects = daily.incidents.map(({ subject, run }) => `- ${subject} (run ${run})`).join('\n');
    if (!lstat(stateFile) && !lstat(untrackedStartFile)) {
      requireThat(notifyRun(c, 'External outage',
        `Three external failures recorded on ${day} UTC. Affected work retries on the normal dispatch interval without spending attempts. Defer an affected issue if it needs to stop occupying its lane.\n${subjects}`,
        false, { required: true, stateFile, untrackedStartFile }), 'External outage notice could not be confirmed', EXIT.transient);
    }
    daily.notified = true;
    writeJson(path, daily);
  });
}

function recordFailure(c, job, record, attempt, proof = undefined) {
  if (!validateAttemptRecord(attempt.check).valid) return;
  const reason = attempt.fixFailure ?? job.reason;
  const decisionPacket = () => packet(c, job.evidence, job.verdict, reason) + (proof ? `\n\n${proof.summary}` : '') + (attempt.diagnosis ?
    `\nRecovery diagnosis: ${attempt.diagnosis.status}${attempt.diagnosis.route ?
      ` (${attempt.diagnosis.route.provider}/${attempt.diagnosis.route.model}, ${attempt.diagnosis.route.effort})` : ''}${attempt.diagnosis.summary ?
      ` — ${attempt.diagnosis.summary}` : ''}. Recovery: ${attempt.diagnosis.outcome}.` : '') +
    (proof && job.recovery?.hadProof && job.recovery.checks.length ? '\nFable executor checks:\n' +
      job.recovery.checks.map(check => `- ${check.action}: ${check.outcome} (${check.evidence})`).join('\n') : '');
  if (job.work && (job.action === 'escalate_t3' || attempt.fixFailure)) {
    // The work directory can expire before a notice is reconciled.
    try { atomicWrite(join(job.work, 'decision-packet.txt'), decisionPacket()); }
    catch (error) { console.error(`dag-rca decision packet: ${error.message}`); }
  }
  const event = { ...gateEvent(c, job.cause, job.evidence, job.verdict), stop: job.action === 'escalate_t3' };
  requireThat(!event.stop || proof, 'RCA stop lacks recovery admission');
  const admission = admit(c.gate, event, { recordOnly: true });
  if (!event.stop || admission.reason === 'previous cycle') return;
  requireThat(admission.action !== 'queue', `RCA stop notice pending: ${admission.reason}`, EXIT.transient);
  const attempts = records(c).flatMap(cause => cause.attempts)
    .filter(a => admission.runs.includes(a.runId) && validateAttemptRecord(a.check).valid)
    .sort((a, b) => a.at.localeCompare(b.at))
    .map((a, index) => `Attempt ${index + 1}: ${a.dag} run ${a.runId}, issue ${a.issue ?? 'unknown'}, stage ${a.stage}\n` +
      `${a.summary}\nAction: ${a.action}${a.fixPr ? ` (${a.fixPr})` : ''}\nChange: ${a.check.change}\nReplay: ${a.check.replay}`).join('\n\n');
  const key = hash(`${job.cause.key}:${c.runId}`);
  const noticeState = { required: true, gate: c.gate, event, attempt: attempt.check,
    stateFile: join(c.queue, `t3-thread-cause-${key}`), untrackedStartFile: join(c.queue, `t3-untracked-cause-${key}`) };
  requireThat(notifyRun(c, 'RCA decision required', `${decisionPacket()}\n\n${attempts}`, true, noticeState),
    'RCA notice could not be confirmed', EXIT.transient);
  record.notified = true;
  record.status = 'escalated';
}

function git(path, args) {
  return checked('git', args, EXIT.transient, { cwd: path, stdio: ['ignore', 'pipe', 'inherit'] }).trim();
}

function owningLane(e, owner) {
  return Object.entries(e.registeredLanes).flatMap(([name, lane]) =>
    lane.repo.toLowerCase() === owner.toLowerCase() ? [{ ...lane, name }] : [])[0];
}

function rebuildCandidate(work, path, diff) {
  try {
    const artifact = readBytes(diff, 64 * 1024 * 1024);
    // Match the four-backtick fence written by attempt inspect.
    const opening = '\n\n````diff\n';
    const closing = Buffer.from('````\n');
    const end = artifact.indexOf(opening);
    const header = end < 0 ? undefined : /^# Candidate ([0-9a-f]{40})\n\nBase ([0-9a-f]{40}) \([^\n]+\)$/.exec(artifact.subarray(0, end).toString('utf8'));
    requireThat(header && artifact[artifact.length - closing.length - 1] === 10 && artifact.subarray(-closing.length).equals(closing),
      'Invalid retained diff.md format');
    const [, originalCommit, baseCommit] = header;
    // The rejected branch may be gone. Apply the retained binary-capable patch
    // to its recorded base in a temporary index, without moving the fix checkout.
    const scratch = mkdtempSync(join(work, 'candidate-'));
    try {
      const indexGit = (args, input) => checked('git', args, EXIT.reject, { cwd: path, input,
        env: { ...process.env, GIT_INDEX_FILE: join(scratch, 'index') },
        stdio: [input ? 'pipe' : 'ignore', 'pipe', 'inherit'] }).trim();
      indexGit(['read-tree', baseCommit]);
      indexGit(['apply', '--cached', '--whitespace=nowarn', '-'], artifact.subarray(end + opening.length, -closing.length));
      const tree = indexGit(['write-tree']);
      const commit = git(path, ['-c', 'user.name=dag-rca', '-c', 'user.email=dag-rca@localhost', 'commit-tree', tree,
        '-p', baseCommit, '-m', `Rebuild rejected candidate ${originalCommit}`]);
      git(path, ['update-ref', 'refs/rca/rejected-candidate', commit]);
      return { commit, originalCommit, baseCommit };
    } finally { rmSync(scratch, { recursive: true, force: true }); }
  } catch (error) {
    const unavailable = `Candidate verification replay unavailable: could not rebuild active attempt diff.md (${error.message})`;
    console.error(`dag-rca: ${unavailable}`);
    return { unavailable };
  }
}

function checkout(work, e, owner = e.owningRepo.repo) {
  requireThat(repoSlug.test(owner), 'Invalid RCA checkout repository');
  owner = owner.toLowerCase();
  const path = join(work, 'checkout');
  const manifest = join(work, 'checkout.json');
  const existing = readJson(manifest);
  if (existing) {
    requireThat(existing.repo === owner && lstat(join(path, '.git'))?.isDirectory(), 'RCA checkout already belongs to a different repository');
    requireThat(resolveFixGate(owningLane(e, owner), path), missingFixGate(owner), EXIT.unavailable);
    return existing;
  }
  const lane = owningLane(e, owner);
  if (lane) requireThat(resolveFixGate(lane), missingFixGate(owner), EXIT.unavailable);
  const repo = `https://github.com/${owner}.git`;
  const source = lane ? git(lane.root, ['remote', 'get-url', 'origin']) : repo;
  const base = e.repositoryBases?.[owner] ?? json(gh(null, ['repo', 'view', owner, '--json', 'defaultBranchRef']))?.defaultBranchRef?.name;
  requireThat(text(base) && text(source), 'Missing repository origin or base branch');
  directory(work);
  git(work, ['clone', '--branch', base, '--single-branch', '--', source, path]);
  const baseCommit = git(path, ['rev-parse', `refs/remotes/origin/${base}`]);
  const candidateReplay = owner === e.repository?.toLowerCase() && e.candidateDiff ? rebuildCandidate(work, path, e.candidateDiff) : undefined;
  const result = { repo: owner, base, baseCommit, path, candidateReplay };
  writeJson(manifest, result);
  requireThat(resolveFixGate(lane, path), missingFixGate(owner), EXIT.unavailable);
  return result;
}

function cleanHead(path) {
  requireThat(!git(path, ['status', '--porcelain']), 'RCA checkout has uncommitted changes');
  return git(path, ['rev-parse', 'HEAD']);
}

function replayAt(job, path, commit, phase) {
  const scratch = mkdtempSync(join(job.work, 'replay-'));
  const checkout = join(scratch, 'checkout');
  try {
    git(path, ['worktree', 'add', '--detach', checkout, commit]);
    const result = run('bash', ['-e', '-c', job.verdict.verify_cmd], { cwd: checkout,
      env: { ...process.env, RCA_WORK: job.work, RCA_CHECKOUT: checkout }, stdio: ['ignore', 'inherit', 'inherit'] });
    console.error(`dag-rca replay ${phase}: ${commit} exited ${result.status}`);
    return result.status;
  } finally {
    try {
      if (lstat(checkout)) git(path, ['worktree', 'remove', '--force', checkout]);
    } finally { rmSync(scratch, { recursive: true, force: true }); }
  }
}

const failedChecks = new Set(['FAILURE', 'ERROR', 'TIMED_OUT', 'ACTION_REQUIRED', 'CANCELLED', 'STARTUP_FAILURE', 'STALE']);
const passedChecks = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED']);
const checkResult = check => check?.conclusion || check?.state;

function fixPrFailure(pr, head) {
  if (pr.state === 'MERGED') return;
  if (pr.state === 'CLOSED') return 'PR was closed without merging';
  if (pr.headRefOid !== head) return 'fix PR head changed after approval';
  if (pr.mergeStateStatus === 'DIRTY') return 'PR has a merge conflict';
  if (pr.mergeStateStatus === 'BEHIND') return 'fix PR is behind base branch';
  const failed = pr.statusCheckRollup?.find(check => failedChecks.has(checkResult(check)));
  if (failed) return `PR check ${failed.name || failed.context || 'unknown'} ended with ${checkResult(failed)}`;
}

function recordFixFailure(attempt, failure, save) {
  attempt.fixFailure = failure;
  attempt.check.replay += `; ${failure}`;
  save();
}

function fixApproval(c, job, record) {
  const { work, verdict: v } = job;
  const fix = readJson(join(work, 'checkout.json'));
  requireThat(fix?.repo === record.owner && fix.path === join(work, 'checkout') &&
    oid.test(fix.baseCommit) && text(v?.verify_cmd), 'RCA fix requires an isolated checkout and verification replay');
  const { path, base, repo } = fix;
  // dag-rca.yaml writes independent review stdout here. A rejection opens
  // with its verdict and can end with findings, unlike an approval.
  const qa = join(work, 'qa.txt');
  const lines = (lstat(qa) ? readFile(qa) : '').trim().split(/\r?\n/);
  requireThat(!/^REJECT(?:$|[ \t:])/.test(lines[0]), 'Independent QA rejected the fix; see qa.txt for findings');
  const head = cleanHead(path);
  requireThat(lines.at(-1) === `APPROVE ${head}` && head !== fix.baseCommit, 'Expected independent QA approval of the exact fix commit');
  const branch = git(path, ['branch', '--show-current']);
  requireThat(id(branch) && branch !== base && branch.startsWith('rca-') && (!v.fix_branch || branch === v.fix_branch), 'Expected the RCA fix branch');
  git(path, ['merge-base', '--is-ancestor', fix.baseCommit, head]);
  const gate = readJson(join(work, 'gate-result.json'));
  requireThat(gate?.passed === true && gate.repo === repo && gate.head === head && gate.base === fix.baseCommit,
    'Expected a passing repository gate for the exact approved fix commit');
  return { path, base, repo, head, branch, baseCommit: fix.baseCommit, candidateReplay: fix.candidateReplay,
    issue: c.url ?? c.identity, incident: incidentKey(c) };
}

const mergeFields = 'url,headRefOid,baseRefName,state,mergeCommit';
const fixPrUrl = (url, repo) => typeof url === 'string' && /^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/[1-9][0-9]*$/.test(url) &&
  url.toLowerCase().startsWith(`https://github.com/${repo}/pull/`);
function viewFix(c, approval, url) {
  requireThat(fixPrUrl(url, approval.repo), 'PR does not belong to the approved repository');
  const pr = json(gh(c, ['pr', 'view', url, '--json', `${mergeFields},mergeStateStatus,statusCheckRollup`], { cwd: approval.path }));
  requireThat(pr?.url === url && pr.baseRefName === approval.base, 'PR does not match the approved fix');
  return pr;
}

function approvedFix(c, job, record, attempt, save, { nonBlocking }) {
  const { work, verdict: v } = job;
  const fix = fixApproval(c, job, record);
  const { path, base, repo, head, branch } = fix;
  const options = { cwd: path };
  const view = () => viewFix(c, fix, job.fixPr);
  const recordTerminalFailure = pr => {
    const failure = fixPrFailure(pr, head);
    if (!failure) return false;
    recordFixFailure(attempt, failure, save);
    return true;
  };

  job.fixPr ??= attempt.fixPr;
  if (!job.fixPr) {
    const useCandidate = v.fault === 'candidate' && repo === c.config.repo.toLowerCase() && job.evidence.hasCandidateDiff;
    const failingCommit = useCandidate ? fix.candidateReplay?.commit : fix.baseCommit;
    const phase = useCandidate ? 'candidate' : 'base';
    requireThat(oid.test(failingCommit), fix.candidateReplay?.unavailable ?? 'Candidate verification replay unavailable: no rebuilt commit', EXIT.reject);
    const replay = hash(JSON.stringify([fix.issue, fix.incident, failingCommit, head, v.verify_cmd]));
    if (job.preMergeReplay) requireThat(job.preMergeReplay === replay, 'Stale pre-merge replay receipt', EXIT.reject);
    else {
      const red = replayAt(job, path, failingCommit, phase);
      requireThat(![125, 126, 127].includes(red), `Verification replay was inconclusive on the ${phase} commit (exit ${red})`, EXIT.reject);
      requireThat(red > 0, `Verification replay must fail on the ${phase} commit`, EXIT.reject);
      requireThat(replayAt(job, path, head, 'fix') === 0, 'Verification replay must pass on the approved fix commit', EXIT.reject);
      attempt.check.replay = `${useCandidate ? 'Rebuilt candidate' : 'Base'} ${failingCommit} exited ${red}; approved fix ${head} passed`;
      job.preMergeReplay = replay;
      save();
    }
    const remoteBranch = `${branch}-${hash(`${fix.issue}:${fix.incident}:${head}`).slice(0, 16)}`;
    const claim = { issue: fix.issue, incident: fix.incident, repo, base, head, branch: remoteBranch };
    checkReceipt(claim, job.prCreation);
    // Don't filter by base: a retargeted PR is a conflict, not absence.
    const matches = json(gh(c, ['pr', 'list', '--repo', repo, '--head', remoteBranch, '--state', 'all', '--json', mergeFields], options));
    requireThat(Array.isArray(matches) && matches.length <= 1 && (!matches.length ||
      (fixPrUrl(matches[0]?.url, repo) && matches[0].headRefOid === head && matches[0].baseRefName === base &&
        ['OPEN', 'MERGED'].includes(matches[0].state))), 'Ambiguous recovery PR on the incident branch', EXIT.reject);
    let url = matches[0]?.url;
    if (!url) {
      // A successful empty list permits resuming this exact approved PR.
      // The push may already have landed, even without a claim on disk.
      const ref = `refs/heads/${remoteBranch}`;
      const remote = git(path, ['ls-remote', '--refs', 'origin', ref]);
      requireThat(!remote || remote === `${head}\t${ref}`, 'Incident branch no longer matches the approved fix', EXIT.reject);
      if (!remote) git(path, ['push', 'origin', `${head}:${ref}`]);
      if (!job.prCreation) {
        job.prCreation = claim;
        save();
      }
      url = gh(c, ['pr', 'create', '--repo', repo, '--head', remoteBranch, '--base', base,
        '--title', v.ticket_title || v.summary, '--body-file', '-'],
      { ...options, input: `${v.root_cause}\n\nRCA for ${fix.issue}, ${c.dag} run ${c.runId}.\n`, stdio: ['pipe', 'pipe', 'inherit'] }).trim();
    }
    requireThat(fixPrUrl(url, repo), 'Could not identify the fix PR', EXIT.transient);
    job.fixPr = attempt.fixPr = record.fixPr = url;
    job.done = false;
    save();
  }

  let pr = view();
  if (recordTerminalFailure(pr)) return true;
  if (pr.state === 'OPEN' && !nonBlocking) {
    const polls = Number(process.env.RCA_CI_REGISTER_POLLS ?? 12);
    const interval = Number(process.env.RCA_CI_REGISTER_INTERVAL_MS ?? 5000);
    requireThat(Number.isSafeInteger(polls) && polls > 0 && Number.isSafeInteger(interval) && interval >= 0,
      'Invalid RCA CI registration polling settings');
    for (let poll = 1; pr.state === 'OPEN' && !pr.statusCheckRollup?.length && poll < polls; poll++) {
      if (interval) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, interval);
      pr = view();
      if (recordTerminalFailure(pr)) return true;
    }
  }
  if (pr.state === 'OPEN') {
    const checks = pr.statusCheckRollup ?? [];
    if (nonBlocking) {
      if (!checks.length || !checks.every(check => passedChecks.has(checkResult(check)))) return false;
    } else {
      requireThat(checks.length > 0, 'No checks registered for the fix PR yet', EXIT.transient);
      try {
        gh(c, ['pr', 'checks', pr.url, '--watch'], options);
      } catch (error) {
        const current = maybe(() => view());
        if (current && recordTerminalFailure(current)) return true;
        if (current?.state !== 'MERGED') throw error;
        pr = current;
      }
    }
  }
  if (pr.state === 'OPEN') {
    let mergeError;
    try {
      gh(c, ['pr', 'merge', pr.url, '--match-head-commit', head, '--squash', '--delete-branch'], options);
    } catch (error) { mergeError = error; }
    pr = view();
    if (recordTerminalFailure(pr)) return true;
    if (pr.state !== 'MERGED' && mergeError) throw mergeError;
  }
  requireThat(pr.state === 'MERGED' && oid.test(pr.mergeCommit?.oid), 'Could not verify the fix PR merge');
  if (pr.headRefOid !== head) {
    recordFixFailure(attempt, 'fix PR head changed after approval', save);
    return true;
  }
  const identity = { issue: fix.issue, incident: fix.incident, pr: job.fixPr, base, head };
  const commit = mergedReceipt(identity, pr);
  job.mergeReceipt = { ...identity, commit };
  attempt.fixCommit = record.fixCommit = commit;
  save();
  return true;
}

function verifyFix(c, job, record, attempt, save, checkOnly = false) {
  const approval = fixApproval(c, job, record);
  const { path, base, head, issue, incident } = approval;
  const identity = { issue, incident, pr: job.fixPr ?? attempt.fixPr, base, head };
  const receipt = { ...identity, commit: attempt.fixCommit };
  requireThat(oid.test(attempt.fixCommit) && attempt.fixPr === identity.pr && (!job.mergeReceipt ||
    Object.keys(receipt).every(key => receipt[key] === job.mergeReceipt[key])), 'Stale or missing fix merge receipt', EXIT.reject);
  mergedReceipt(identity, viewFix(c, approval, identity.pr), attempt.fixCommit);
  git(path, ['fetch', 'origin', base]);
  const ancestry = run('git', ['merge-base', '--is-ancestor', attempt.fixCommit, `refs/remotes/origin/${base}`],
    { cwd: path, stdio: ['ignore', 'ignore', 'inherit'] });
  requireThat(ancestry.status === 0, 'Cannot confirm the recorded merge commit on the approved base',
    ancestry.status === 1 ? EXIT.reject : EXIT.transient);
  if (checkOnly) return;
  if (replayAt(job, path, attempt.fixCommit, 'merged') !== 0) {
    recordFixFailure(attempt, 'Verification replay must pass on the merged commit', save);
    return;
  }
  attempt.check.replay += `; merged commit ${attempt.fixCommit} passed`;
  attempt.verified = true;
  record.status = 'fixed';
  record.verifiedAt = new Date().toISOString();
}

const retainedDir = c => join(c.state, 'runs', c.runId);
const experimentState = c => readJson(join(retainedDir(c), 'experiment.json'));
const liveReviewRequired = 'Retained review cannot replace mandatory live-host checks and teardown verification';

function retainedDeferral(c) {
  if (c.kind !== 'experiment_inconclusive' || !c.issue || !c.config.laneFile) return;
  return maybe(() => {
    const state = experimentState(c);
    if (state?.phase !== 'deferred' || state.verdict !== 'INCONCLUSIVE') return;
    const dir = retainedDir(c);
    const snapshot = readJson(join(dir, 'issue.json'));
    if (snapshot?.url?.toLowerCase() !== c.url || snapshot.number !== Number(c.issue)) return;
    const config = loadLane(c.config.laneFile, { REPO_ROOT: c.config.root });
    const report = readFile(join(dir, 'report.md'), config.reportLimit + 1);
    const expected = expectedDeferral({ url: c.url, runId: c.runId, base: state.baseCommit, body: snapshot.body,
      report, digest: state.digest, offline: state.offline, live: state.liveHost });
    return sameDeferral(state.deferral, expected) ? expected : undefined;
  });
}

function retainedReviewRoutes(c) {
  const config = loadLane(c.config.laneFile, { REPO_ROOT: c.config.root });
  const state = experimentState(c);
  if (config.experimentLiveHost || state?.liveHost) return { reason: liveReviewRequired };
  try {
    const routing = loadRouting(config.root, config.env);
    const producer = state?.models?.impl_model;
    // Report missing provenance or an exhausted QA pool before choosing an analyst.
    independentReviewRoute(routing, [producer]);
    const parent = routing.env.ROUTING_PARENT_PROVIDER;
    const tried = [];
    let reason;
    for (;;) {
      let analyst;
      try { analyst = resolveRoute(routing, 'rca', { parent, implementers: tried, transport: 'pi' }); }
      catch (error) { if (reason && error instanceof KitError) return { reason }; throw error; }
      try {
        const reviewer = independentReviewRoute(routing, [producer, analyst.piModel]);
        return { analyst: analyst.piModel, reviewer: reviewer.piModel };
      } catch (error) {
        if (!(error instanceof KitError) || routing.env.RCA_MODEL) throw error;
        reason = error.message;
        tried.push(analyst.provider);
      }
    }
  } catch (error) {
    if (!(error instanceof KitError)) throw error;
    return { reason: error.message };
  }
}

function retainedReport(c, work) {
  requireThat(c.experiment && c.issue, 'Retained re-review requires an experiment issue');
  const config = loadLane(c.config.laneFile, { REPO_ROOT: c.config.root });
  const state = experimentState(c);
  requireThat(!config.experimentLiveHost && !state?.liveHost, liveReviewRequired);
  const dir = retainedDir(c);
  const retained = [join(dir, 'report.md'), join(dir, 'review', 'report.md'), join(c.state, 'pi', c.runId, 'runner', 'report.md')]
    .find(path => lstat(path)?.isFile());
  requireThat(retained, 'No retained experiment report');
  const source = readReport(retained, config.reportLimit, { preserveBytes: true });
  requireThat(state?.digest === undefined || matchesEvidence(source, state.digest), 'Original retained experiment bytes changed');
  const draft = 'retained-report.md';
  // Identify a draft relative to the workspace so restoring it for
  // reconciliation does not invalidate the planned input.
  const path = lstat(join(work, draft)) ? draft : retained;
  const report = path === retained ? source : readReport(join(work, draft), config.reportLimit, { preserveBytes: true });
  return { path, report, digest: evidenceDigest(report), sourceDigest: evidenceDigest(source), outcome: report.split('\n')[0].slice('VERDICT: '.length) };
}

function approvedRetained(c, work, input) {
  const candidate = retainedReport(c, work);
  const { report, outcome, digest, path, sourceDigest } = candidate;
  requireThat(['PASS', 'FAIL'].includes(outcome) && !unsafeText(report), 'Retained review requires a publishable experiment result');
  const samePath = input?.path === path || (path === 'retained-report.md' && input?.path === join(work, path));
  requireThat(samePath && input.digest === digest && input.outcome === outcome &&
    (input.sourceDigest === undefined || input.sourceDigest === sourceDigest), 'Retained review evidence changed after planning');
  const approval = readFile(join(work, 'retained-review.txt'));
  requireThat(!checkDecision(approval, { marker: 'APPROVE ', accepted: [`APPROVE ${outcome}`],
    seal: `REPORT SHA256: ${digest}`, exact: true }).problem, 'Retained report approval does not match its verdict and bytes');
  return candidate;
}

function publishRetained(c, job, attempt, save) {
  if (job.retainedPassSummary === undefined) {
    const { report, outcome } = approvedRetained(c, job.work, job.retainedInput ?? readJson(join(job.work, 'retained-input.json')));
    const issue = readIssue(c);
    if (!job.holdChecked) {
      job.holdEvent = workflowHold(c, job.evidence, issue);
      job.holdChecked = true;
      save();
    }
    const fence = '`'.repeat(Math.max(4, ...[...report.matchAll(/`+/g)].map(match => match[0].length + 1)));
    commentOnce(c, 'experiment', `Experiment verdict: **${outcome}**\n\n${fence}text\n${report}${report.endsWith('\n') ? '' : '\n'}${fence}`);
    issueClose(c);
    if (!release(c, job, save, readIssue(c))) return;
    if (outcome === 'PASS') {
      // A notice outage must not replay publication or turn a published PASS into an RCA escalation.
      job.retainedPassSummary = report.split('\n')[1];
      save();
    }
  }
  attempt.verified = true;
  if (job.retainedPassSummary !== undefined) {
    const proof = recoveryAdmission(c);
    if (!proof) {
      job.awaitingRecoveryEvidence = true;
      return false;
    }
    delete job.awaitingRecoveryEvidence;
    notifyRun(c, 'experiment PASS', `Experiment verdict: PASS\n${job.retainedPassSummary}\n${c.url}\n\n${proof.summary}\n`,
      false, { purpose: 'experiment-decision', required: true });
  }
  return true;
}

function stopJob(c, job, record, attempt, save, proof) {
  const delivery = c.issue && c.config.laneFile;
  const released = () => delivery && incidentReleased(c, incidentTime(c, job.evidence));
  let wasReleased;
  confirmStop(job, save, () => {
    if (!delivery) return;
    // A failed read leaves the hold unconfirmed without suppressing the notice.
    wasReleased = false;
    const issue = readIssue(c);
    if (issue.state !== 'OPEN') {
      wasReleased = maybe(released, false);
      return;
    }
    wasReleased = released();
    if (!wasReleased && !blocked(issue)) patchLabel(c, 'add');
  }, () => {
    // Settle the notice without sending it, so the legacy digest cannot replay it.
    if (!attempt.fixFailure && (wasReleased ?? maybe(released))) return;
    return recordFailure(c, job, record, attempt, proof);
  });
}

// Only a repair of the issue's own candidate can deliver the issue. Owned
// faults and fixes in another repository always return it to delivery.
const canDeliverIssue = (c, v, repo) => Boolean(c.issue && c.config.laneFile && !c.experiment &&
  v?.fault === 'candidate' && repo === c.config.repo.toLowerCase());

// `evidenceHandoff` marks a review that can use AWAITS, so its absence there
// means code remains. Reviews without the marker predate that choice.
// Give QA the full criteria; evidence.json holds a filtered, truncated copy.
// Without this file QA cannot confirm delivery and the issue is retried.
function writeDeliveryIssue(c, v, repo, work) {
  const path = join(work, 'delivery-issue.json');
  rmSync(path, { force: true });
  if (!canDeliverIssue(c, v, repo)) return;
  try {
    const { title, body, state } = issueView(c, 'title,body,state');
    if (state === 'OPEN' && text(body)) writeJson(path, { url: c.url, digest: bodyDigest(body), title, body, evidenceHandoff: true });
  } catch (error) { console.error(`dag-rca delivery criteria: ${error.message}`); }
}

// QA judges acceptance coverage separately from approving the fix. The seal
// binds that decision to this issue, its exact criteria and the approved head;
// the merge receipt binds the head to the verified commit. DELIVERS confirms
// every criterion. AWAITS confirms a complete implementation but lists criteria
// that still lack evidence, so it can hold the issue but never close it.
function deliveryEvidence(c, job, record, attempt) {
  const { repo, head, base } = fixApproval(c, job, record);
  if (!attempt.verified || !canDeliverIssue(c, job.verdict, repo)) return;
  // Only the line directly before the final APPROVE counts. Text after the seal
  // could retract it, and more than one seal is ambiguous.
  const lines = readFile(join(job.work, 'qa.txt')).trim().split(/\r?\n/);
  const [, seal, url, digest, commit] = /^(DELIVERS|AWAITS) (\S+) ([a-f0-9]{64}) ([a-f0-9]{40,64})$/.exec(lines.at(-2) ?? '') ?? [];
  if (lines.filter(line => /^(?:DELIVERS|AWAITS) /.test(line)).length !== 1 || url?.toLowerCase() !== c.url || commit !== head) return;
  const listed = lines.filter(line => line.startsWith('OUTSTANDING '));
  const evidence = { issue: c.url, incident: incidentKey(c), digest, pr: attempt.fixPr, base, head, commit: attempt.fixCommit };
  // Naming an unverified criterion contradicts a claim of full delivery.
  if (seal === 'DELIVERS') return listed.length ? undefined : { evidence };
  const outstanding = listed.map(line => /^OUTSTANDING ([1-9]): (\S.*)$/.exec(line))
    .map(match => ({ criterion: Number(match?.[1]), required: match?.[2] }));
  const adjacent = lines.slice(0, -2).slice(-listed.length).every(line => line.startsWith('OUTSTANDING '));
  if (!listed.length || !adjacent || new Set(outstanding.map(item => item.criterion)).size !== listed.length ||
    !outstanding.every(({ required }) => text(required) && safe(required, 400))) return;
  return { evidence, outstanding };
}

// A restored label can guard publication but cannot prove release authority.
// GitHub accepts a redundant add without emitting an event. A concurrent add
// by the same account therefore looks identical to our own successful write.
function confirmEvidenceHold(c, job, save, issue) {
  if (job.evidenceHoldAfter === undefined) return true;
  // Discard ownership inferred by older versions, including on resume.
  if (job.holdEvent) {
    delete job.holdEvent;
    save();
  }
  // Older versions checked an unacknowledged hold without recording the result.
  // Check such a hold again while it is live. A recorded null is final.
  const recheck = !job.evidenceHoldWritten && job.unacknowledgedHold === undefined && blocked(issue);
  if (job.holdChecked && !recheck) return true;
  if (!blocked(issue)) {
    // The recorded write left no hold. Forget it so that a later, unrelated
    // hold from the same account is not mistaken for it.
    delete job.evidenceHoldAfter;
    save();
    return true;
  }
  const events = blockedEvents(c).filter(({ id }) => id > job.evidenceHoldAfter).sort((a, b) => a.id - b.id);
  const event = events.at(-1);
  if (event?.event !== 'labeled') return false;
  const actor = json(gh(c, ['api', 'user']))?.login;
  requireThat(actor, 'Cannot confirm ownership of the evidence hold', EXIT.transient);
  const candidate = events.length === 1 && event.actor?.login === actor ? event.id : undefined;
  job.publicationEvent = job.evidenceHoldWritten ? candidate : undefined;
  // RCA stopped before recording the result of its write. The hold may be its
  // own or an unrelated one, so it can only support publishing the request.
  job.unacknowledgedHold = job.evidenceHoldWritten ? undefined : candidate ?? null;
  job.holdChecked = true;
  save();
  return true;
}

// Wait for a visible hold before publication. Never grant release authority.
function placeEvidenceHold(c, job, save, after) {
  // Invalidate previous ownership before writing. Persist acknowledgement
  // before readback so an interrupted confirmation can still resume.
  job.evidenceHoldAfter = after;
  delete job.publicationEvent;
  delete job.unacknowledgedHold;
  delete job.evidenceHoldWritten;
  delete job.holdEvent;
  delete job.holdChecked;
  save();
  patchLabel(c, 'add');
  job.evidenceHoldWritten = true;
  save();
  const held = readIssue(c);
  return blocked(held) && confirmEvidenceHold(c, job, save, held);
}

// Returns false while the hold is unconfirmed. A release made after the handoff
// is respected instead of holding the issue again.
function restoreEvidenceHold(c, job, save, issue) {
  if (blocked(issue) || incidentReleased(c, incidentTime(c, job.evidence))) return true;
  return placeEvidenceHold(c, job, save, blockedEvent(c)?.id ?? 0);
}

// The implementation landed, so another delivery run would receive an unchanged
// task. Keep the issue open and blocked with its missing evidence on record.
// Returns undefined when the handoff no longer matches the issue's criteria.
function holdForEvidence(c, job, save, evidence, outstanding) {
  const issue = readIssue(c);
  if (issue.state !== 'OPEN') return true;
  if (!confirmEvidenceHold(c, job, save, issue)) return false;
  const { body } = issueView(c, 'body');
  if (bodyDigest(body) !== evidence.digest) return;
  const criteria = acceptanceLines(parseSections(body)).map(({ check }) => check).filter(text);
  if (!outstanding.every(({ criterion }) => criteria[criterion - 1])) return;
  job.evidenceHold = { evidence, outstanding: outstanding.map(item => ({ ...item, text: criteria[item.criterion - 1] })) };
  save();
  // Hold before publishing: a failed comment must not leave the issue eligible.
  if (!restoreEvidenceHold(c, job, save, issue)) return false;
  const numbers = outstanding.map(item => item.criterion).join(', ');
  commentOnce(c, 'rca-evidence-hold', [
    `The verified RCA repair ${evidence.pr} landed on ${evidence.base} at ${evidence.commit} (Dagu run ${c.runId}). ` +
      'Independent QA found the implementation complete, but some acceptance evidence is missing. This is not delivery approval.',
    `Hold reason: verification only. Acceptance evidence is outstanding for criteria: ${numbers}. No code change is pending.`,
    ...job.evidenceHold.outstanding.map(item => `- Criterion ${item.criterion}: ${item.text}\n  - Required evidence: ${item.required}`),
    'Close this issue once the evidence confirms every criterion. Remove `blocked` only if the evidence shows that the code must change.',
  ].join('\n\n'));
  // Publishing the hold may race an edit to the acceptance criteria.
  const current = readIssue(c);
  if (current.state !== 'OPEN') return true;
  if (current.bodyDigest !== evidence.digest) return;
  return restoreEvidenceHold(c, job, save, current);
}

// Repairs that merged before the AWAITS handoff have no sealed statement about
// missing evidence. Review prose is too varied to classify with patterns, so a
// model reads the retained review and criteria once. Its answer can justify
// asking for an independent check but never becomes a DELIVERS or AWAITS
// attestation. The answer is cached by commit, criteria and review.
const assessmentPath = (c, { review, criteria, receipt }) =>
  join(c.queue, `assessment-${hash(JSON.stringify([c.url, receipt.commit, criteria.digest, review]))}.json`);

// Runs an action that may return an issue to delivery. If it stopped for an
// assessment, get one without holding the lane lock, then run it again. The
// action must be resumable and must recheck live state. With no model available
// it stays pending and a later sweep retries.
function lockedReturn(c, state, action) {
  const attempt = () => {
    delete c.unassessed;
    return locked(state, action, true);
  };
  const result = attempt();
  const repair = c.unassessed;
  if (!repair) return result;
  const { criteria, review } = repair;
  const assessment = assessRetainedReview(join(kitBin, 'pi'), c.config.laneFile, join(c.queue, 'routes'), c.config.root,
    { issue: c.url, title: criteria.title, criteria: criteria.body, review });
  if (!assessment) {
    console.error(`dag-rca legacy review of ${c.url}: no assessment available; retrying on a later sweep`);
    return result;
  }
  writeJson(assessmentPath(c, repair), assessment);
  return attempt();
}

// The approved review as written. Any seal line means this is not a legacy review.
function retainedReview({ work, artifacts, mergeReceipt }) {
  const review = (maybe(() => readFile(join(rcaEvidenceDir(work, artifacts), 'qa.txt'))) ?? '').trim().replaceAll('\r\n', '\n');
  const lines = review.split('\n');
  return lines.at(-1) === `APPROVE ${mergeReceipt.head}` && lines.slice(0, -1).some(text) &&
    !lines.some(line => /^(?:REJECT|DELIVERS|AWAITS|OUTSTANDING)\b/.test(line)) ? review : undefined;
}

const issueJobs = c => readdirSync(c.queue).filter(name => /^job-[a-f0-9]{64}\.json$/.test(name))
  .map(name => maybe(() => readJson(join(c.queue, name))))
  .filter(job => job?.lane === c.config.name && String(job.issue) === String(c.issue));

// L1 recovery keeps `escalate_t3` on a job whose merged repair it verified. It
// also marks an attempt verified after other effects, such as a retry, so an
// escalated job needs the recorded replay of its merge commit as well.
const verifiedRepair = (job, attempt) => Boolean(attempt?.verified && !attempt.fixFailure && (job.action === 'fix_pr' ||
  (job.action === 'escalate_t3' && job.previousAction === 'fix_pr' &&
    attempt.check?.replay?.includes(`merged commit ${attempt.fixCommit} passed`))));

// Only the latest merged candidate repair describes the current implementation.
// Repairs of other faults or repositories do not change it, however recent.
function legacyRepair(c, jobs) {
  const repo = c.config.repo.toLowerCase();
  const [latest] = jobs.filter(job => job.verdict?.fault === 'candidate' && fixPrUrl(job.mergeReceipt?.pr, repo)).map(job => {
    const context = { ...c, dag: job.dag, runId: job.runId, kind: job.kind, identity: [job.lane, job.dag, job.runId, job.issue, job.kind].join(':') };
    return { job, context, attempt: jobAttempt(context, job) };
  }).sort((a, b) => Date.parse(b.attempt?.at) - Date.parse(a.attempt?.at));
  if (!latest) return;
  const { job, context, attempt } = latest;
  const { mergeReceipt: receipt } = job;
  // The initiating job may be unrelated. Check the selected repair itself
  // after ranking, never falling back to an older unheld implementation.
  if (heldIncidents(c.queue).has(incidentHash(job)) || job.delivery || job.evidenceHold || !verifiedRepair(job, attempt) ||
    !Number.isFinite(Date.parse(attempt.at)) || receipt.issue !== c.url || receipt.incident !== incidentKey(context) ||
    !oid.test(receipt.commit) || receipt.commit !== attempt.fixCommit || receipt.pr !== attempt.fixPr) return;
  const criteria = maybe(() => readJson(join(rcaEvidenceDir(job.work, job.artifacts), 'delivery-issue.json')));
  if (criteria?.url !== c.url || criteria.evidenceHandoff || !text(criteria.body) || bodyDigest(criteria.body) !== criteria.digest) return;
  const review = retainedReview(job);
  return review ? { context, receipt, criteria, review, digest: criteria.digest, at: Date.parse(attempt.at) } : undefined;
}

const verificationPath = c => join(c.queue, `verification-${hash(c.url)}.json`);

// An obsolete request cannot authorize removing a shared label. Surface the
// manual check instead of silently leaving a returned issue blocked.
function withdrawRequest(c, request, save, issue) {
  if (request.evidenceHoldAfter === undefined || issue.state !== 'OPEN') return false;
  if (!confirmEvidenceHold(c, request, save, issue)) return;
  if (blocked(issue) && request.publicationEvent && blockedEvent(c)?.id === request.publicationEvent) {
    commentOnce(c, 'rca-review-restored-hold',
      'The retained review no longer supports a verification-only hold. RCA cannot establish who added `blocked`. Check for independent holds before returning this issue to delivery.');
  }
  return false;
}

// Ask for independent verification instead of returning a merged legacy repair
// to implementation. Returns true while that request holds the issue, false if
// the issue may take the normal path, and undefined if the request is pending.
// The caller holds the lane state lock through lockedReturn(), which supplies a
// missing assessment.
function requestVerification(c, issue, sweep = false) {
  if (!c.issue || !c.config.laneFile || c.experiment || issue?.state === 'CLOSED' || operatorHold(c)) return false;
  const jobs = issueJobs(c);
  const repair = legacyRepair(c, jobs);
  if (!repair) return false;
  const { context, receipt, digest } = repair;
  const path = verificationPath(c);
  const previous = readJson(path);
  const request = previous?.commit === receipt.commit && previous.digest === digest ? previous :
    { issue: c.url, pr: receipt.pr, commit: receipt.commit, digest };
  if (request.released || (sweep && request.published)) return false;
  const current = issue ?? readIssue(c);
  const save = () => writeJson(path, request);
  if (current.state !== 'OPEN' || current.bodyDigest !== digest) return withdrawRequest(context, request, save, current);
  if (!confirmEvidenceHold(c, request, save, current)) return;
  // Every removal since the repair must be one RCA recorded. Any other removal
  // returned the issue to delivery on purpose and is respected.
  const events = blockedEvents(c).sort((a, b) => a.id - b.id);
  const claimed = new Set(jobs.filter(job => job.releaseClaimed).map(job => job.holdEvent));
  if (events.some((event, index) => event.event === 'unlabeled' && !(Date.parse(event.created_at) <= repair.at) &&
    !(events[index - 1]?.event === 'labeled' && claimed.has(events[index - 1].id)))) {
    request.released = true;
    save();
    return false;
  }
  // A running delivery hands off its own incident, which reaches this check.
  if (!blocked(current) && (!sweep || !drained(c))) return false;
  const assessment = readJson(assessmentPath(c, repair));
  if (assessment && assessment.remaining !== 'evidence') return withdrawRequest(context, request, save, current);
  // Hold before assessing. The model runs without the lane lock, so an eligible
  // issue could otherwise be reserved for implementation in the meantime.
  if (!blocked(current) && !placeEvidenceHold(c, request, save, events.at(-1)?.id ?? 0)) return;
  // Another incident or operator owns this hold.
  const requestHold = request.publicationEvent ?? request.unacknowledgedHold;
  if (sweep && (!requestHold || (blocked(current) && requestHold !== events.at(-1)?.id))) return false;
  if (!assessment) {
    c.unassessed = repair;
    return;
  }
  if (!request.published) {
    const review = repair.review.split('\n');
    const gaps = assessment.lines.map(number => review[number - 1]).filter(line => safe(line, 400));
    commentOnce(context, 'rca-verification-request', [
      `The verified RCA repair ${receipt.pr} landed on ${receipt.base} at ${receipt.commit} (Dagu run ${context.runId}), and the issue criteria have not changed since its review.`,
      'Hold reason: independent verification requested. The retained QA review names acceptance evidence it could not obtain. ' +
        'It did not confirm delivery, and this request does not either.',
      ...(gaps.length ? [`From the retained review:\n\n${gaps.map(line => `> ${line.trim()}`).join('\n>\n')}`] : []),
      'Check every acceptance criterion against the merged commit. Close this issue once the evidence confirms them all. Remove `blocked` only if the code must change.',
      ...(request.unacknowledgedHold ? ['RCA cannot establish who added `blocked`. Check for independent holds before removing it.'] : []),
    ].join('\n\n'));
    // Publishing the request may race an edit to the acceptance criteria.
    const after = readIssue(c);
    if (after.state !== 'OPEN' || after.bodyDigest !== digest) return withdrawRequest(context, request, save, after);
    request.published = true;
    save();
  }
  return true;
}

// Every retry of the affected issue passes here, including one granted after
// its cause issue closed.
function returnToDelivery(c, job, save, issue, requireDrain = false) {
  if (job.holdEvent && blocked(issue)) {
    const held = requestVerification(c, issue);
    if (held !== false) return held;
    issue = readIssue(c); // Recheck after assessment.
  }
  return release(c, job, save, issue, requireDrain);
}

// Repairs already returned to delivery have no pending job to resume them.
function recoverLegacyRepairs(dags, jobs, held) {
  const seen = new Set();
  for (const path of jobs) {
    try {
      const job = readJson(path);
      if (!job?.done || !job.issue || !job.mergeReceipt || job.delivery || job.evidenceHold ||
        held.has(incidentHash(job)) || seen.has(job.mergeReceipt.issue)) continue;
      const c = contextFor(dags, job.lane, job.dag, job.runId, job.issue, job.kind);
      seen.add(job.mergeReceipt.issue);
      if (!c.config.laneFile || !lstat(c.state)) continue;
      lockedReturn(c, c.state, () => requestVerification(c, undefined, true));
    } catch (error) { console.error(`dag-rca verification request (${basename(path)}): ${error.message}`); }
  }
}

// Returns undefined when the evidence no longer covers the issue. The comment
// and closure (or the manual hold) are reconciled independently of the repair.
export function completeDelivery(c, job, save, evidence) {
  checkReceipt(evidence, job.delivery?.evidence);
  const finishManual = () => {
    finishPostLand(c, { commit: evidence.commit, setup: job.delivery.setup, summary: job.delivery.comment, kind: 'rca-delivered' });
    return true;
  };
  if (job.delivery?.setup) return finishManual();
  if (manualOwnerHold(c)) {
    finishPostLand(c); // A separate landed handoff owns closure.
    return true;
  }
  const issue = readIssue(c);
  if (issue.state === 'CLOSED' && !job.delivery) return true;
  if (issue.state === 'OPEN' && issue.bodyDigest !== evidence.digest) return;
  if (!job.delivery) {
    const { body } = issueView(c, 'body');
    if (bodyDigest(body) !== evidence.digest) return;
    const setup = postLandHostSetup(body);
    // Retain the text so a retry compares the same comment.
    job.delivery = { evidence, setup, comment: `Delivered to ${evidence.base} at ${evidence.commit} by the verified RCA repair ${evidence.pr} (Dagu run ${c.runId}). ` +
      'Independent QA confirmed the acceptance criteria.' };
    save();
    if (setup) return finishManual();
  }
  if (!job.holdChecked) {
    // Delivery places its hold before the handoff. A later hold is unrelated,
    // even when the same account added it.
    job.holdEvent = workflowHold(c, job.evidence, issue, incidentTime(c, job.evidence));
    job.holdChecked = true;
    save();
  }
  commentOnce(c, 'rca-delivered', job.delivery.comment);
  // Publishing the receipt may race an edit to the acceptance criteria.
  const current = readIssue(c);
  if (current.state === 'OPEN') {
    if (manualOwnerHold(c)) {
      finishPostLand(c);
      return true;
    }
    if (current.bodyDigest !== evidence.digest) return;
    issueClose(c);
  }
  const closed = readIssue(c);
  if (closed.state !== 'CLOSED') return false;
  // Close before releasing our hold so the issue is never eligible in between.
  // Operator holds and labels that RCA does not own stay in place.
  // A claim without a removal means RCA stopped in between. Retrying is safe:
  // the issue is closed, and release() rechecks that the live hold is still ours.
  delete job.releaseClaimed;
  return Boolean(release(c, job, save, closed));
}

// A closed issue normally resolves an incident. If RCA closed it, its own hold
// can still be waiting for release. A manual handoff also resumes while open.
function resumeDelivery(c, job, save) {
  if (!job.delivery || (!job.delivery.setup && readIssue(c).state !== 'CLOSED')) return;
  return locked(c.state, () => completeDelivery(c, job, save, job.delivery.evidence), true);
}

function finishVerifiedFix(c, job, save, record, attempt) {
  resetFixedNotice(c, job, record, attempt);
  save();
  if (!c.issue || !c.config.laneFile) return true;
  const coverage = job.delivery?.setup ? { evidence: job.delivery.evidence, outstanding: undefined } : deliveryEvidence(c, job, record, attempt);
  directory(c.state, { create: true });
  // Partial repairs must respect the same incident boundary as completion.
  // Legacy incidents without an end time retain ordinary requeue checks.
  return lockedReturn(c, c.state, () => (coverage && (coverage.outstanding ? holdForEvidence(c, job, save, coverage.evidence, coverage.outstanding) :
    completeDelivery(c, job, save, coverage.evidence))) ??
    advance(c, job, save, record, 'requeue', job.verdict, false, incidentTime(c, job.evidence)));
}

function reportRecoveryStall(c, job, save, step, exhausted = true) {
  if (!exhausted) {
    console.error(`dag-rca recovery (${c.dag} run ${c.runId}): ${step}`);
    return;
  }
  if (job.recoveryStatus === 'reported' || job.recoveryStatus === 'resolved') return;
  try {
    let issue, hold, since;
    if (c.issue) {
      issue = readIssue(c);
      if (issue.state !== 'OPEN' || !blocked(issue)) return;
      const events = blockedEvents(c);
      const at = incidentTime(c, job.evidence);
      if (incidentReleased(c, at, events) ||
          (!Number.isFinite(at) && events.some(event => event.event === 'unlabeled'))) return;
      const last = events.sort((a, b) => b.id - a.id)[0];
      if (last?.event === 'unlabeled') return;
      hold = last?.id;
      if (Number.isFinite(Date.parse(last?.created_at))) since = last.created_at;
    }
    if (!job.recoveryStatus) {
      job.recoveryStatus = 'pending';
      save();
    }
    const recordedCause = job.verdict?.cause_key ?? (job.verdict?.cause_issue ? job.cause.cause : undefined);
    const cause = noticeText(recordedCause).slice(0, 120);
    const issueTitle = noticeText(issue?.title);
    const subject = issue ? c.url : `cause:${job.cause.key}`;
    const lane = c.config.repo.split('/').at(-1);
    const title = issue ? `Bloqueado: ${lane} #${c.issue} — ${issueTitle}` :
      `Falla sin resolver: ${c.dag} — ${cause}`;
    const taskReason = operatorReason(job.verdict?.task_reason);
    // The reviewed summary explains the stop; job.reason can be only a code.
    const reason = [job.verdict?.summary, job.verdict?.root_cause, job.reason].map(noticeText)
      .find(value => value !== unrecorded) ?? unrecorded;
    const body = [
      issue ? `Issue bloqueado: ${issueTitle} — ${c.url}` : `Flujo bloqueado: ${c.dag} — ${cause}`,
      `Bloqueado desde: ${since ?? unrecorded}`,
      `Motivo original: ${reason}`,
      `Qué falta según la ejecución: ${noticeText(job.evidence?.detail)}`,
      `Por qué Dagu no pudo resolverlo: ${step}.`,
      `Acción de Pones: ${recoveryRequest(taskReason, Boolean(issue))}`,
      `DAG: ${c.dag}. Ejecución: ${c.runId}.`,
      '', relayRecoveryNotice,
    ].join('\n');
    if (!recoveryStatusNotice({ ...c, identity: issue ? (hold === undefined ? c.identity : `${subject}:blocked:${hold}`) : subject }, 'stalled', body,
      { subject, title, legacyIdentity: c.identity })) return;
  } catch (error) {
    console.error(`dag-rca recovery status (${c.dag} run ${c.runId}): ${error.message}`);
    return;
  }
  job.recoveryStatus = 'reported';
  save();
}

function updateRecoveryStatus(c, job, save, resolved = false) {
  if (job.recoveryStatus === 'resolved') return;
  if (!job.recoveryStatus && job.action !== 'escalate_t3') return;
  try {
    if (!resolved && c.issue) {
      const issue = readIssue(c);
      resolved = issue.state === 'CLOSED' || (job.done && !blocked(issue)) || incidentReleased(c, incidentTime(c, job.evidence));
    }
    if (!resolved) return;
    job.recoveryStatus = 'resolved';
    save();
  } catch (error) { console.error(`dag-rca recovery status: ${error.message}`); }
}

function stalledStep(job, attempt) {
  const step = job.recovery?.diagnosis.actions[job.recovery.checks.length]?.kind;
  if (step) return `falta confirmar el efecto del paso \`${step}\``;
  return ({
    unavailable: 'la ruta o el proveedor del diagnóstico técnico no está disponible',
    interrupted: 'el diagnóstico técnico se interrumpió y la misma llamada no se puede repetir',
    'route-unverified': 'no se pudo verificar la ruta del diagnóstico técnico',
    invalid: `el diagnóstico técnico devolvió un plan inválido (${diagnosisRejection(attempt.diagnosis?.rejection)})`,
  })[attempt.diagnosis?.status] ?? (job.recovery
    ? 'el plan de recuperación terminó sin una resolución verificada'
    : 'RCA no pudo confirmar evidencia de recuperación');
}

function diagnoseBeforeStop(c, job, record, attempt, save, sweep) {
  const resumed = resumeDelivery(c, job, save);
  if (resumed !== undefined) {
    job.recoveryResolved = resumed;
    return resumed;
  }
  let proof = recoveryAdmission(c);
  if (proof?.kind !== 'operator' && !(proof && job.stopRecoveryReviewed)) {
    const result = technicalDiagnosis(c, job, record, attempt, save, sweep, proof);
    if (result === 'pending' || result === 'diagnosis-stopped') {
      reportRecoveryStall(c, job, save, stalledStep(job, attempt), result === 'diagnosis-stopped');
      return false;
    }
    if (result === 'resolved') {
      job.recoveryResolved = true;
      return true;
    }
    // The plan can fail after closing the issue. Resume that on the next sweep.
    if (job.delivery && readIssue(c).state === 'CLOSED') return false;
    proof = recoveryAdmission(c);
  }
  if (!proof) {
    if (!job.awaitingRecoveryEvidence && job.verdict?.fault !== 'external') {
      // Count the checked failure toward retry limits, without reserving a notice.
      admit(c.gate, gateEvent(c, job.cause, job.evidence, job.verdict), { recordOnly: true });
    }
    job.awaitingRecoveryEvidence = true;
    // Do not leave a capped failure eligible for another delivery run. Keep
    // existing holds and never claim an operator's hold as RCA-releasable.
    if (c.issue && c.config.laneFile && !job.escalationHoldDone) {
      const issue = readIssue(c);
      if (issue.state !== 'OPEN' || incidentReleased(c, incidentTime(c, job.evidence))) {
        job.recoveryResolved = true;
        return true;
      }
      if (!blocked(issue)) patchLabel(c, 'add');
      reportRecoveryStall(c, job, save, stalledStep(job, attempt));
      job.escalationHoldDone = true;
    } else reportRecoveryStall(c, job, save, stalledStep(job, attempt));
    return false;
  }
  delete job.awaitingRecoveryEvidence;
  // Persist admission before starting the hold/notice. Reconciliation of a
  // partially delivered stop must not start a new diagnosis or apply a plan.
  job.stopRecoveryReviewed = true;
  save();
  stopJob(c, job, record, attempt, save, proof);
  return true;
}

function checkCauseLink(c, job, record) {
  const url = job.linkTarget?.url;
  if (!url || !job.linkReceipt) return false;
  checkReceipt({ issue: c.url, incident: incidentKey(c), cause: job.cause.key, target: url }, job.linkReceipt);
  const links = dependencyGraph(c)(c.url).children.filter(child => child.url.toLowerCase() === url);
  if (links.length !== 1 || links[0].state !== 'OPEN') return false;
  job.blocker = url;
  if (!job.linkTarget.upgrade) record.linkedIssue = url;
  return true;
}

function recoveryOptions(c, job, record, attempt, issue) {
  const v = job.verdict;
  const liveIssue = issue?.state === 'OPEN';
  const owner = job.cause.owner;
  const targets = [...new Set([job.linkTarget?.url, record.linkedIssue, v?.cause_issue?.toLowerCase(),
    ...(job.evidence.causeCandidates ?? []).map(item => item.url)])].filter(url => url !== c.url && issueOwner(url) === owner);
  const criteriaConflict = v?.classification === 'rule-conflict' || operatorReason(v?.task_reason) === 'criteria-conflict';
  const nativeCriteria = nativeCriteriaRecovery(c, job);
  const causeAllowed = liveIssue && !nativeCriteria && !issue.rootCause && !job.releaseClaimed;
  const retry = liveIssue && !nativeCriteria && !job.evidence.taskBlocked &&
    job.previousAction !== 'requeue' && !job.analysisExhausted &&
    !job.releaseClaimed && decision(c, job.evidence, v, job.cause, job.work).route === 'requeue';
  return {
    repair_criteria: liveIssue && criteriaConflict && !job.criteriaStopped && !job.releaseClaimed ?
      true : 'No unresolved criteria conflict eligible for targeted hygiene',
    reuse_cause: causeAllowed && targets.length ? targets : 'No eligible issue in the retained owner repository',
    file_cause: causeAllowed && !job.linkTarget && v?.owner_repo === owner && v?.cause_key && hasValidTicket(v) ?
      true : 'No unused, shape-valid retained cause ticket with an established owner',
    verify_fix: job.previousAction === 'fix_pr' && job.mergeReceipt && attempt.fixCommit && !attempt.fixFailure ?
      true : 'No matching approved merge receipt without a failed verification',
    retry: retry ? true : 'No unused retry authorized by lane policy and the retry budget',
  };
}

function recoveryAction(c, job, record, attempt, save, action, options, summary) {
  const { kind, target } = action;
  // A retained plan cannot substitute another link or a retry for the
  // confirmed prerequisite, or rerun a native setup that has stopped.
  requireThat(!nativeCriteriaRecovery(c, job) ||
    (kind === 'repair_criteria' && !job.criteriaStopped), 'Recovery must verify the confirmed criteria prerequisite', EXIT.reject);
  const allowed = options[kind];
  requireThat(allowed === true || (Array.isArray(allowed) && allowed.includes(target)),
    typeof allowed === 'string' ? allowed : 'Requested target is outside the retained cause options', EXIT.reject);
  const v = job.verdict;
  if (kind === 'verify_fix') {
    verifyFix(c, job, record, attempt, save, attempt.verified);
    requireThat(attempt.verified && !attempt.fixFailure, 'The approved merge did not pass verification replay', EXIT.reject);
    save();
    if (!finishVerifiedFix(c, job, save, record, attempt)) return;
    return `Approved merge ${attempt.fixCommit} confirmed on its base and replay passed`;
  }
  const state = kind === 'repair_criteria' ? c.primaryState : c.state;
  directory(state, { create: true });
  return lockedReturn(c, state, () => {
    const issue = readIssue(c);
    requireThat(issue.state === 'OPEN', 'Affected issue is no longer open', EXIT.reject);
    if (kind === 'repair_criteria') {
      if (!advance(c, job, save, record, 'issue_hygiene', { summary, root_cause: v?.root_cause ?? '' }, true)) return;
      const input = criteriaInput(c, job);
      if (input) return `Native criteria prerequisite confirmed: ${input}`;
      const current = readIssue(c);
      requireThat(confirmedRcaHygiene(c, current.bodyDigest, true), 'No current criteria edit matches the targeted hygiene receipt', EXIT.reject);
      return `Targeted hygiene edit matches current issue body ${current.bodyDigest}`;
    }
    if (kind === 'retry') {
      if (!drained(c)) return;
      requireThat(!operatorHold(c) && !issue.labels.includes('deferred') && !dependencyGraph(c)(c.url).children.some(node => node.state === 'OPEN'),
        'Current Planning state does not allow another delivery run', EXIT.reject);
      if (!job.recovery.retryClaimed) {
        requireThat(decision(c, job.evidence, v, job.cause, job.work).route === 'requeue', 'Retry is no longer authorized', EXIT.reject);
        admit(c.gate, gateEvent(c, job.cause, job.evidence, v), { recordOnly: true });
        job.recovery.retryClaimed = true;
        save();
      }
      if (!advance(c, job, save, record, 'requeue')) return;
      if (readJson(verificationPath(c))?.published && blocked(readIssue(c))) return 'Independent verification requested; the issue stays held';
      requireThat(!blocked(readIssue(c)), 'The current hold is not authorized for release', EXIT.reject);
      return 'Lane retry eligibility read back with no open dependency or blocked hold';
    }
    requireThat(!job.linkTarget || !target || job.linkTarget.url === target, 'Cannot replace a claimed cause link', EXIT.reject);
    requireThat(!target || !record.linkedIssue || record.linkedIssue === target, 'Cannot replace the recorded cause issue', EXIT.reject);
    // Do not allow reuse to fall back to creation; filing uses only the retained ticket.
    const verdict = { ...v, fault: 'owned', cause_issue: target ?? v?.cause_issue,
      ...(kind === 'reuse_cause' ? { ticket_title: '', ticket_body: '' } : {}) };
    if (!advance(c, job, save, record, 'file_issue', verdict, true)) return;
    requireThat(checkCauseLink(c, job, record), 'No current dependency matches the cause-link receipt', EXIT.reject);
    return `Native dependency confirmed: ${job.blocker}`;
  });
}

function recoveryExcerpt(value, fallback) {
  const evidence = excerpt(value).slice(-1200);
  return evidence && safe(evidence, 1200) ? evidence : fallback;
}

function technicalDiagnosis(c, job, record, attempt, save, sweep, proof) {
  const v = job.verdict;
  // Do not use technical recovery to override the rollout guard or retry a
  // separately classified infrastructure outage. Mere analyst labels such as
  // new-permission are NOT verified authority exceptions.
  if (!c.config.laneFile || hasKitPrerequisiteEvidence(observedEvidence(job.evidence)) ||
    (v?.fault === 'external' && !job.evidence.taskBlocked)) return;
  const issue = c.issue ? readIssue(c) : undefined;
  if (issue?.state === 'CLOSED') return 'resolved';
  if (!job.recovery) {
    // When an already-authorized effect becomes visible again, finish its
    // deterministic path before paying for a new diagnosis.
    const linked = job.previousAction === 'file_issue' && maybe(() => checkCauseLink(c, job, record));
    const fixed = job.previousAction === 'fix_pr' && attempt.verified && !attempt.fixFailure && maybe(() => {
      verifyFix(c, job, record, attempt, save, true);
      return true;
    });
    const repaired = job.previousAction === 'issue_hygiene' && !job.criteriaStopped && issue &&
      (criteriaInput(c, job) || confirmedRcaHygiene(c, issue.bodyDigest, false));
    if (linked || fixed || repaired) {
      try {
        const state = repaired ? c.primaryState : c.state;
        directory(state, { create: true });
        const done = fixed ? finishVerifiedFix(c, job, save, record, attempt) :
          lockedReturn(c, state, () => advance(c, job, save, record, repaired ? 'issue_hygiene' : 'file_issue'));
        if (!done) return 'pending';
        attempt.verified = true;
        return 'resolved';
      } catch (error) {
        if (error.status === EXIT.transient || (repaired && criteriaInput(c, job))) throw error;
        job.reason = `Verified effect but completion failed: ${excerpt(error.message)}`;
      }
    }
  }
  const queue = join(c.queue, 'diagnoses');
  const options = job.recovery?.options ?? recoveryOptions(c, job, record, attempt, issue);
  const symptoms = excerpt(observedEvidence(job.evidence));
  const evidence = {
    issue: c.url, stage: job.evidence.stage, symptoms, reason: excerpt(job.reason), cause: excerpt(v?.root_cause),
    taskBlocked: Boolean(job.evidence.taskBlocked), issueBody: excerpt(issue?.body),
    causeCandidates: job.evidence.causeCandidates, authorizedActions: options,
    recoveryEvidence: proof?.summary,
    attempts: record.attempts.filter(item => !item.verified).slice(-4).map(item => ({ action: item.action,
      change: excerpt(item.check?.change), replay: excerpt(item.check?.replay), failure: excerpt(item.fixFailure ?? item.error) })),
  };
  const normalized = value => value?.replaceAll(c.runId, '<run>');
  const key = ['structured-v1', c.url ?? c.dag, job.cause.key, evidence.stage, normalized(symptoms), issue?.bodyDigest,
    normalized(evidence.reason), normalized(evidence.cause), evidence.taskBlocked, options];
  if (proof) key.push(evidenceDigest(normalized(proof.summary)));
  const cacheKey = JSON.stringify(key);
  const routeKey = maybe(() => JSON.stringify(escalationRouteKey(c.config)), 'unconfigured');
  const diagnosis = job.recovery?.diagnosis ?? diagnoseOnce(queue, key, evidence, input => {
    sweep?.add(cacheKey);
    return fableDiagnosis(join(kitBin, 'pi'), c.config.laneFile, join(queue, 'routes'), c.config.root, input);
  }, { retryUnavailable: sweep && !sweep.has(cacheKey), routeKey });
  attempt.diagnosis = { ...diagnosis, outcome: 'pending' };
  if (incompleteDiagnosis(diagnosis.status)) {
    // Unavailability is not exhaustion. Keep unproved cases out of L2, but
    // do not strand a stop backed by an independent, incident-bound L1 record.
    if (!proof) return diagnosis.status === 'unavailable' ? 'pending' : 'diagnosis-stopped';
    attempt.diagnosis.outcome = 'not completed; independent L1 evidence admits the stop';
    return;
  }
  if (diagnosis.status !== 'planned') {
    attempt.diagnosis.outcome = 'no valid plan';
    return; // A malformed plan is not evidence of exhaustion.
  }
  const recovery = job.recovery ??= { diagnosis, options, checks: [], hadProof: Boolean(proof) };
  const { checks } = recovery;
  if (checks.some(check => check.outcome === 'verified')) {
    // A verified terminal effect was saved before the job was marked done.
    attempt.verified = true;
    attempt.diagnosis.outcome = 'verified resolution';
    return 'resolved';
  }
  save(); // Bind the plan and its option snapshot before invoking any executor.
  for (const action of diagnosis.actions.slice(checks.length)) {
    try {
      const verified = recoveryAction(c, job, record, attempt, save, action, options, diagnosis.summary);
      if (!verified) return 'pending';
      checks.push({ action: action.kind, outcome: 'verified', evidence: verified });
      attempt.verified = true;
      attempt.diagnosis.outcome = 'verified resolution';
      save();
      return 'resolved';
    } catch (error) {
      if (error.status === EXIT.transient || error.status === EXIT.unavailable) throw error;
      checks.push({ action: action.kind, target: action.target, outcome: 'failed',
        evidence: recoveryExcerpt([action.target, error.message].filter(Boolean).join(': '), 'Executor rejected or could not verify the effect') });
      save();
    }
  }
  attempt.diagnosis.outcome = 'no verified resolution';
  // The bounded plan is finished. Retained candidates are alternatives, not
  // required attempts. Report omissions without claiming they were checked.
  if (!recoveryAdmission(c)) {
    const path = recoveryEvidencePath(c.queue, c.identity);
    const unselected = Object.entries(options).flatMap(([kind, available]) => {
      const tried = checks.filter(check => check.action === kind);
      if (available === true && !tried.length) return [kind];
      if (!Array.isArray(available)) return [];
      const count = available.filter(target => !tried.some(check => check.target === target)).length;
      return count ? [`${kind} (${count} unselected target${count === 1 ? '' : 's'})`] : [];
    });
    const deterministic = [job.reason, attempt.check?.change, attempt.check?.replay].filter(text).join('\n');
    const actions = [
      { action: job.previousAction ?? 'Deterministic RCA', outcome: 'ineffective',
        evidence: recoveryExcerpt(deterministic, 'No verified deterministic recovery') },
      ...checks,
      ...Object.entries(options).filter(([kind, value]) => typeof value === 'string' && !checks.some(check => check.action === kind))
        .map(([action, evidence]) => ({ action, outcome: 'not-applicable', evidence })),
    ];
    directory(dirname(path), { create: true });
    if (!lstat(path)) writeJson(path, { version: 1, incident: c.identity, actions,
      remaining: `The bounded recovery plan completed without a verified resolution.\n` +
        (unselected.length ? `Not selected in the bounded plan: ${unselected.join(', ')}.\n` : '') +
        `Diagnosis: ${diagnosis.summary}\nDecision needed: ${diagnosis.decision}` });
  }
}

function terminalJob(job, attempt, reason) {
  if (job.action !== 'escalate_t3') job.previousAction = job.action;
  job.action = attempt.action = 'escalate_t3';
  job.reason = reason;
  job.done = false;
}

function processJob(c, job, opts = {}) {
  if (opts.phase === 'reconcile' && job.artifacts && !lstat(job.work)) {
    return withRcaSnapshot(job, work => processWorkJob(c, { ...job, work }, opts, job.work));
  }
  return processWorkJob(c, job, opts);
}

function processWorkJob(c, job, { phase = 'action', nonBlocking = false, diagnosisSweep = undefined }, durableWork = job.work) {
  if (job.done) return true;
  const { record, save: saveCause } = causeState(c, job.cause);
  const attempt = record.attempts.find(attempt => attempt.incident === incidentKey(c));
  requireThat(attempt, 'Missing RCA attempt for pending action');
  const save = () => {
    saveCause();
    writeJson(jobPath(c), { ...job, work: durableWork });
    withQueue(c.queue, () => saveHistory(c, { cause: job.cause, attempt, done: !!job.done }));
  };
  const externalRetry = () => job.action === 'requeue' && job.verdict?.fault === 'external';
  try {
    if (['requeue', 'enroll_credential'].includes(job.action)) {
      // A queued release can outlive the policy or notice state that admitted it.
      const planned = decision(c, job.evidence, job.verdict, job.cause, job.work);
      job.action = attempt.action = ['requeue', 'issue_hygiene', 'noop'].includes(planned.route) ? planned.route : 'escalate_t3';
      job.reason = planned.reason;
    }
    // Older stop jobs can have been queued by the notice state alone. Resume
    // safe deterministic recovery, but do not reset an exhausted action or
    // bypass the fix and retained-review QA paths.
    if (job.action === 'escalate_t3' && !job.previousAction && !attempt.fixFailure && !job.stopNoticeDone && !job.stopRecoveryReviewed) {
      const planned = decision(c, job.evidence, job.verdict, job.cause, job.work);
      if (planned.route === 'issue_hygiene' || planned.route === 'noop') {
        job.action = attempt.action = planned.route;
        job.reason = planned.reason;
        delete job.awaitingRecoveryEvidence;
      }
    }
    let done;
    if (job.action === 'escalate_t3') {
      save();
      done = diagnoseBeforeStop(c, job, record, attempt, save, diagnosisSweep);
    } else if (job.action === 'fix_pr') {
      if (phase !== 'verify' && !attempt.fixCommit && !attempt.fixFailure &&
        !approvedFix(c, job, record, attempt, save, { nonBlocking })) {
        job.done = false;
        save();
        return false;
      }
      if (!attempt.fixFailure && phase !== 'action') {
        verifyFix(c, job, record, attempt, save, attempt.verified);
      }
      if (attempt.fixFailure) {
        terminalJob(job, attempt, attempt.fixFailure);
        save();
        done = diagnoseBeforeStop(c, job, record, attempt, save, diagnosisSweep);
      } else if (attempt.verified) {
        done = finishVerifiedFix(c, job, save, record, attempt);
      }
    } else if (job.action === 'rereview_retained') {
      done = locked(c.state, () => publishRetained(c, job, attempt, save), true);
    } else if (job.action === 'noop' || !c.issue || !c.config.laneFile) done = true;
    else {
      const state = job.action === 'issue_hygiene' ? c.primaryState : c.state;
      directory(state, { create: true });
      done = lockedReturn(c, state, () => advance(c, job, save, record));
    }
    const nativeSetup = job.action === 'issue_hygiene' && criteriaInput(c, job);
    if (externalRetry()) {
      save();
      externalOutageNotice(c, attempt);
    } else if (!nativeSetup && !attempt.verified && !['fix_pr', 'escalate_t3', 'file_issue'].includes(job.action)) {
      save();
      recordFailure(c, job, record, attempt);
    }
    job.done = Boolean(done);
    updateRecoveryStatus(c, job, save, job.done && Boolean(nativeSetup || job.recoveryResolved || attempt.verified));
    delete attempt.error;
  } catch (error) {
    attempt.error = excerpt(error.message) || 'RCA action failed; see the RCA run logs';
    console.error(`dag-rca: ${error.message}`);
    if (error instanceof DependencyStop) {
      terminalJob(job, attempt, attempt.error);
      save();
      return processWorkJob(c, job, { phase, nonBlocking, diagnosisSweep }, durableWork);
    }
    const nativeCriteria = !job.criteriaStopped && criteriaInput(c, job) &&
      (job.action === 'issue_hygiene' || job.previousAction === 'issue_hygiene');
    const transient = error.status === EXIT.transient || (nativeCriteria && error.status === EXIT.unavailable);
    if (phase === 'reconcile' && !externalRetry() && !transient && (job.action !== 'escalate_t3' || nativeCriteria)) {
      job.reconcileFailures = (job.reconcileFailures ?? 0) + 1;
      if (job.reconcileFailures >= reconciliationLimit) {
        if (nativeCriteria) job.criteriaStopped = true;
        terminalJob(job, attempt, `Reconciliation failed ${reconciliationLimit} times: ${attempt.error}`);
        save();
        return processWorkJob(c, job, { phase, nonBlocking, diagnosisSweep }, durableWork);
      }
    }
    save();
    if (phase !== 'reconcile' && !externalRetry()) throw error;
    return false;
  }
  save();
  return job.done;
}

function isRecurrence(c, record) {
  if (record.status === 'fixed') return true;
  if (!record.issueUrl) return false;
  return maybe(() => json(gh(c, ['issue', 'view', record.issueUrl, '--json', 'state'])))?.state === 'CLOSED';
}

function apply(c, e, v, work, { fallback = false, retainedInput = undefined, terminal = undefined, preparedFix = undefined } = {}) {
  directory(c.queue, { create: true });
  const path = jobPath(c);
  return locked(`${path}.lock`, () => applyLocked(c, e, v, work, { fallback, path, retainedInput, terminal, preparedFix }));
}

function applyLocked(c, e, v, work, { fallback, path, retainedInput, terminal, preparedFix }) {
  const previous = readJson(path);
  if (previous?.done) return;
  if (terminal?.analysisExhausted && recordedFix(previous, jobAttempt(c, previous))) return;
  const replacing = !fallback && !terminal && needsNewFix(c, previous, work) &&
    e.previousFix?.checkout === join(previous.work, 'checkout');
  // An action replay from an obsolete work directory must not deliver or
  // replace the newer fix.
  if (!terminal && previous?.action === 'fix_pr' && previous.work !== work && !replacing) return;
  const cause = (!replacing && previous?.cause) || causeIdentity(c, e, v);
  const update = () => {
    const pending = readJson(path);
    if (pending?.done) return;
    if (pending?.cause && terminal) {
      const { record, save } = causeState(c, cause);
      const attempt = record.attempts.find(a => a.incident === incidentKey(c));
      if (attempt && validateAttemptRecord(attempt.check).valid) {
        // Analysis exhaustion does not exhaust a separate, durable recovery
        // job. In particular, continue hygiene or dependency reconciliation.
        if (terminal.analysisExhausted && (['issue_hygiene', 'file_issue', 'requeue'].includes(pending.action) ||
          pending.retainedPassSummary !== undefined)) {
          return processJob(c, pending, { phase: 'reconcile', nonBlocking: true });
        }
        if (pending.action !== 'escalate_t3') terminalJob(pending, attempt, terminal.reason);
        if (terminal.analysisExhausted) pending.analysisExhausted = true;
        save();
        writeJson(path, pending);
        return processJob(c, pending, { phase: 'reconcile', nonBlocking: true });
      }
    }
    if (pending?.cause && !terminal && !replacing) {
      if (preparedFix || (fallback && pending.action === 'fix_pr')) return;
      if (fallback && pending.action === 'rereview_retained' && pending.retainedPassSummary === undefined) {
        const { record, save } = causeState(c, pending.cause);
        const attempt = record.attempts.find(a => a.incident === incidentKey(c));
        if (!attempt?.verified) {
          requireThat(attempt, 'Missing RCA attempt for pending action');
          terminalJob(pending, attempt, 'Recovery did not complete; verify the failure before retrying');
          save();
          writeJson(path, pending);
        }
      }
      return processJob(c, pending);
    }
    const { record, save } = causeState(c, cause);
    if (retainedInput) approvedRetained(c, work, retainedInput);
    let planned = terminal ? escalate(terminal.reason) : preparedFix ?? decision(c, e, v, cause, work);
    if (planned.route === 'noop') return;
    if (fallback && !['escalate_t3', 'requeue', 'issue_hygiene', 'file_issue'].includes(planned.route)) {
      planned = escalate('Recovery did not complete; verify the failure before retrying');
    }
    const action = planned.route;
    const proof = recoveryAdmission(c);
    const check = terminal?.check ?? checkedAttempt(e, v) ?? (proof && {
      cause: { evidence: proof.summary }, change: 'Reviewed the incident-bound recovery evidence', replay: planned.reason,
    });
    if (!check) {
      withQueue(c.queue, () => saveHistory(c, { stage: e.stage, diagnosis: 'missing or invalid checked attempt' }));
      return recordDeferredIncident(c.gate, gateEvent(c, cause), 'missing or invalid checked attempt');
    }
    const index = record.attempts.findIndex(a => a.incident === incidentKey(c));
    const existing = record.attempts[index];
    if (!existing || replacing) {
      const recurrence = !['owned', 'external'].includes(v?.fault) && isRecurrence(c, record);
      const summary = v?.summary ?? e.detail ?? 'RCA investigation did not produce a verdict';
      record.summary = summary;
      const attempt = { incident: incidentKey(c), issue: c.issue ?? null, issueUrl: c.url, dag: c.dag, runId: c.runId,
        stage: e.stage, summary, action, check, fixPr: null, fixBranch: v?.fix_branch, verified: false,
        at: existing?.at ?? new Date().toISOString(), recurrence };
      if (existing) record.attempts[index] = attempt;
      else record.attempts.push(attempt);
      save();
    } else if (terminal) {
      Object.assign(existing, { check, action });
      save();
    }
    const evidence = { stage: e.stage, issue: e.issue, hasCandidateDiff: Boolean(e.candidateDiff),
      taskBlocked: e.taskBlocked, releasable: e.releasable,
      current: e.current, handoffAt: e.handoffAt, detail: e.detail, fixGateUnavailable: e.fixGateUnavailable,
      historyCount: e.history?.length, siblingCount: Object.keys(e.siblings ?? {}).length,
      excerpts: e.excerpts, recurrence: e.recurrence, attempts: record.attempts.length - 1,
      missingIncident: e.missingIncident, incidentGaps: e.incidentGaps,
      causeCandidates: (e.repositoryIssues?.[cause.owner] ?? []).slice(0, 12).map(issue => ({ url: issue.url.toLowerCase(), title: excerpt(issue.title) })),
    };
    const job = { action, reason: planned.reason, evidence, verdict: v, cause, work, artifacts: c.artifacts, retainedInput,
      analysisExhausted: terminal?.analysisExhausted, recoveryStatus: pending?.recoveryStatus,
      reviewerModel: action === 'rereview_retained' ? e.retainedReview?.reviewer : undefined,
      lane: c.config.name, dag: c.dag, runId: c.runId, issue: c.issue, kind: c.kind };
    if (replacing && previous.cause.key !== cause.key) {
      const old = causeState(c, previous.cause);
      old.record.attempts = old.record.attempts.filter(a => a.incident !== incidentKey(c));
      old.save();
    }
    writeJson(path, job);
    if (preparedFix) return;
    return processJob(c, job, terminal ? { phase: 'reconcile', nonBlocking: true } : undefined);
  };
  // If the diagnosis changed, move the attempt under both cause locks.
  const causes = (replacing && previous.cause.key !== cause.key ? [previous.cause, cause] : [cause])
    .sort((a, b) => a.key.localeCompare(b.key));
  return causes.reduceRight((next, key) => () => withCause(c, key, next), update)();
}

function writeHandoff(c, { stage, detail, releasable = false }, at = new Date().toISOString()) {
  const dir = join(c.state, 'runs', c.runId);
  directory(dir, { create: true });
  writeJson(join(dir, `rca-${c.kind}.json`), { dag: c.dag, runId: c.runId, issue: c.issue,
    stage, detail, releasable: releasable === true, at });
}

// Call under deferred.lock for intake and deferred retries.
function enqueueAnalysis(c) {
  requireThat(c.dag !== 'dag-rca', 'RCA must not enqueue itself');
  if (retainedDeferral(c)) return;
  const intake = readJson(intakePath(c)) ?? {};
  const job = readJson(jobPath(c));
  if (intake.enqueued || recordedFix(job, jobAttempt(c, job))) return;
  const failures = intake.failedRuns?.length ?? 0;
  if (failures >= analysisLimit) return;
  const retry = intake.outageRetries ? `-outage-${intake.outageRetries}` : '';
  const intakeId = `rca-${intakeKey(c).slice(0, 32)}${failures ? `-${failures + 1}` : ''}${retry}`;
  try {
    dagu(['enqueue', 'dag-rca', '--params',
      `LANE=${c.config.name} DAG=${c.dag} RUN_ID=${c.runId} ISSUE=${c.issue ?? ''} KIND=${c.kind}`,
      '--run-id', intakeId]);
  } catch (error) {
    // A lost enqueue response must not submit another run on the next sweep.
    if (!maybe(() => history('dag-rca', ['--run-id', intakeId]))?.some(row => row.runId === intakeId)) throw error;
  }
  directory(dirname(intakePath(c)), { create: true });
  writeJson(intakePath(c), { ...intake, enqueued: true, runId: intakeId });
}

const analysisOutage = code => [String(EXIT.unavailable), String(EXIT.transient)].includes(code);

function recordedAnalysisOutage(child) {
  // When the handler did not write its handoff, check the identified run's
  // structured Dagu status, not agent output or arbitrary log excerpts.
  const status = json(dagu(['status', 'dag-rca', '--run-id', child, '--format', 'json']));
  requireThat(status?.dagRunId === child && Array.isArray(status.steps), 'Missing RCA run status', EXIT.transient);
  return status.steps.some(step => step.name === 'analyze' && failed(step.status) &&
    analysisOutage(/^exit status (\d+)$/.exec(step.error)?.[1]));
}

function recordAnalysisFailure(c, child, outage = false, previousFix = undefined) {
  const path = intakePath(c);
  const intake = readJson(path) ?? {};
  if (outage) {
    if ((intake.runId && intake.runId !== child) || intake.lastOutage === child) return intake;
    intake.outageRetries = (intake.outageRetries ?? 0) + 1;
    intake.lastOutage = child;
  } else {
    intake.failedRuns ??= [];
    if (intake.failedRuns.includes(child) || intake.failedRuns.length >= analysisLimit) return intake;
    intake.failedRuns.push(child);
    if (previousFix) intake.previousFix = previousFix;
  }
  // Replaying a handler must not clear a later submitted retry.
  if (!intake.runId || intake.runId === child) intake.enqueued = false;
  directory(dirname(path), { create: true });
  writeJson(path, intake);
  return intake;
}

function deferAnalysisFailure(c, child, outage, work) {
  const { dag, runId, issue, kind, queue } = c;
  directory(queue, { create: true });
  return locked(join(queue, 'deferred.lock'), () => {
    const job = readJson(jobPath(c));
    if (job?.done || recordedFix(job, jobAttempt(c, job))) return;
    const intake = readJson(intakePath(c));
    if (outage && (intake?.lastOutage === child || (intake?.runId && intake.runId !== child))) return;
    const previousFix = !outage ? failedFixEvidence(c, job, work, c.artifacts) : undefined;
    // Persist the failure before changing intake so reconciliation can finish
    // either write after an interruption.
    recordDeferredIncident(c.gate, { dag, runId, issue, retry: { lane: c.config.name, kind },
      analysisFailure: child, analysisOutage: outage, analysisWork: previousFix ? work : undefined,
      analysisArtifacts: previousFix?.artifacts },
      outage ? 'The dag-rca analysis is temporarily unavailable' : 'The dag-rca analysis run failed');
    return recordAnalysisFailure(c, child, outage, previousFix);
  });
}

function stopFailedAnalysis(c, intake) {
  const failure = excerpt(intake.previousFix?.error);
  const reason = `Two dag-rca runs failed for this incident (${intake.failedRuns.join(', ')})` +
    (failure ? `; last fix failure: ${failure}` : '');
  const handoff = getHandoff(c);
  const logs = diagnostics(c.state, c.dag, c.runId, undefined, handoff?.stage);
  apply(c, { stage: handoff?.stage, detail: excerpt(handoff?.detail), taskBlocked: logs.taskBlocked }, undefined, undefined, { terminal: {
    reason, analysisExhausted: true, check: { cause: { evidence: reason }, change: 'Stopped automatic RCA analysis retries',
      replay: 'Both attempts reached the dag-rca failure handler or were confirmed failed in Dagu history' },
  } });
  return readJson(jobPath(c))?.done;
}

function notifySelfFailure(c, event, reason) {
  const proof = recoveryAdmission(c);
  if (!proof) return false;
  const check = { cause: { evidence: reason }, change: 'Retained the failed RCA run without enqueuing another RCA run',
    replay: `Dagu reported failure for dag-rca run ${c.runId}` };
  event = { ...event, stop: true };
  const admission = admit(c.gate, event, { recordOnly: true });
  if (admission.action === 'queue') return admission.reason === 'previous cycle';
  const key = hash(`${c.dag}:${c.runId}:${c.kind}`);
  return notifyRun(c, 'RCA workflow failed', `Summary: ${reason}\nReview the retained dag-rca run before retrying.\n\n${proof.summary}`, true, {
    gate: c.gate, event, attempt: check, stateFile: join(c.queue, `t3-thread-self-${key}`),
    untrackedStartFile: join(c.queue, `t3-untracked-self-${key}`),
  });
}

function deferSelfFailure(dags, values) {
  const { 'run-id': runId, kind = 'infrastructure', stage = 'failure' } = values;
  requireThat(id(runId) && kind === 'infrastructure' && text(stage), 'Invalid RCA workflow failure');
  directory(join(dags, '.dag-rca'), { create: true });
  locked(join(dags, '.dag-rca', 'deferred.lock'), () => {
    const reason = 'The dag-rca workflow failed';
    const event = { dag: 'dag-rca', runId, retry: { kind, stage, detail: reason } };
    // Persist before resolving the registration or delivering the notice.
    recordDeferredIncident(gateDir(dags), event, reason);
    const c = contextFor(dags, undefined, event.dag, runId, undefined, kind);
    if (!getHandoff(c)) writeHandoff(c, event.retry);
    notifySelfFailure(c, { ...event, repo: c.config.repo.toLowerCase(), cause: 'rca.workflow-failed' }, reason);
  });
}

function reconcileLegacyStop(c, path) {
  withCause(c, readJson(path).cause, () => {
    const job = readJson(path);
    if (!job.done) return;
    const save = () => writeJson(path, job);
    updateRecoveryStatus(c, job, save, job.recoveryResolved);
    if (job.action !== 'escalate_t3' || job.stopNoticeDone || job.recoveryResolved || job.recoveryStatus === 'resolved' ||
        !c.config.laneFile || !c.issue || noticeRecorded(c.gate, gateEvent(c, job.cause))) return;
    const issue = readIssue(c);
    if (issue.state !== 'OPEN' || !blocked(issue) || incidentReleased(c, incidentTime(c, job.evidence))) return;
    const proof = recoveryAdmission(c);
    // The old digest still suppresses legacy L2 notices, but is not a
    // receipt for this incident in the status backlog.
    const legacyDigest = lstat(join(c.queue, 'legacy-stop-digest-v1'));
    if (!proof || legacyDigest) {
      const step = proof ? 'no hay un acuse confirmado de la decisión anterior' :
        'RCA no pudo confirmar evidencia de recuperación';
      reportRecoveryStall(c, job, save, step);
      return;
    }
    const reason = job.reason ?? 'RCA stopped recovery';
    requireThat(notifyRun(c, 'RCA decision required', `${reason}\n\n${proof.summary}`, true, {
      required: true, gate: c.gate, stateFile: `${path}.thread`, untrackedStartFile: `${path}.start-attempted`,
      event: { ...gateEvent(c, job.cause), stop: true },
      attempt: { cause: { evidence: reason }, change: 'Reviewed retained RCA job', replay: 'Verified issue is open and blocked' },
    }), 'Legacy RCA stop notice could not be confirmed', EXIT.transient);
    job.stopNoticeDone = true;
    save();
  }, false);
}

// A manifest is supplied by the scheduled owner, never by issue fields or the
// diagnosis model. The owning lane publishes readiness separately, after QA.
const correctionDigest = value => hash(JSON.stringify(value));
const digestPattern = /^[a-f0-9]{64}$/;

function correctionDependencies(c) {
  const graph = dependencyGraph(c, true);
  const root = graph(c.url);
  const seen = new Map();
  function visit(node) {
    const url = node.url.toLowerCase();
    if (seen.has(url)) return;
    const children = node.children.map(child => {
      requireThat(child.blocking.nodes.some(link => link.url.toLowerCase() === url && link.state === node.state),
        'Native prerequisite endpoints disagree', EXIT.transient);
      return child.url.toLowerCase();
    }).sort();
    seen.set(url, [url, node.state, children]);
    node.children.forEach(visit);
  }
  visit(root);
  return { graph, root, digest: correctionDigest([...seen.values()].sort()), clear: root.children.every(node => node.state === 'CLOSED') };
}

function correctionReadiness(c, job, attempt, entry, issue, dependencies, hold) {
  const dir = join(c.primaryState, 'rca', 'corrections');
  const ready = readJson(join(dir, `${c.issue}.json`));
  const diagnosis = correctionDigest([job.cause.key, attempt.check]);
  const prior = job.evidence?.issue?.bodyDigest;
  const checks = ready?.checks;
  requireThat(ready?.version === 1 && ready.incident === c.identity && ready.issue === c.url &&
    ready.effect === (entry.fulfillment ? 'complete' : 'release') && ready.revision === issue.revision &&
    Number.isFinite(Date.parse(issue.updatedAt)) && ready.priorBody === (prior ?? null) && ready.diagnosis === diagnosis &&
    ready.holdEvent === hold.id && ready.dependencies === dependencies.digest && ready.outcomePreserved === true &&
    ready.newAuthority === false && ready.independentQA === 'PASS' && checks &&
    entry.checks.every(key => Object.hasOwn(checks, key) && digestPattern.test(checks[key])),
  'Owning workflow has not verified this exact correction and remaining authority', EXIT.reject);
  requireThat(entry.checks.every(key => maybe(() => hash(readBytes(join(dir, `${c.issue}-${key}.proof`), 65536))) === checks[key]),
    'Independent correction evidence is missing or changed', EXIT.reject);
  const criteria = job.action === 'issue_hygiene' || job.previousAction === 'issue_hygiene' ||
    job.verdict?.classification === 'rule-conflict' || operatorReason(job.verdict?.task_reason) === 'criteria-conflict';
  if (criteria) {
    // Native prerequisite setup has its own recovery owner. Local criteria
    // edits need the scope-checked #2406 receipt, not just a matching body.
    requireThat(!job.criteriaStopped && !nativeCriteriaRecovery(c, job) &&
      [false, true].some(diagnosed => confirmedRcaHygiene(c, issue.bodyDigest, diagnosed)),
    'No scope-verified criteria repair for this revision', EXIT.reject);
  }
  return { diagnosis, readiness: correctionDigest(ready), checks, revision: issue.revision, dependencies: dependencies.digest, hold: hold.id };
}

function fulfillmentProof(c, entry, issue, deps) {
  const { source, dependent, runId, review, targetBody } = entry.fulfillment;
  const url = number => c.url.replace(/\d+$/, number);
  const successor = readIssue({ ...c, issue: source, url: url(source) });
  const run = history(c.config.name, ['--run-id', runId]).find(row => row.runId === runId);
  requireThat(successor.state === 'CLOSED' && successor.stateReason === 'COMPLETED' &&
    (run?.status === 4 || /^(success|succeeded)$/i.test(String(run?.status))),
  'Replacement delivery is not confirmed complete', EXIT.reject);
  const next = deps.graph(url(dependent));
  requireThat(deps.root.blocking.nodes.some(link => link.url.toLowerCase() === url(dependent) && link.state === next.state) &&
    next.children.some(child => child.url.toLowerCase() === c.url && child.state === deps.root.state),
  'Completion does not match the native dependent', EXIT.reject);
  const runState = join(c.primaryState, 'runs', runId);
  const prepared = readJson(join(runState, 'delivery-issue.json'));
  const report = readBytes(join(runState, 'host-evidence', 'host-review.md'), 65536);
  requireThat(issue.bodyDigest === targetBody && prepared?.number === Number(source) && prepared.url?.toLowerCase() === url(source) &&
    createHash('sha256').update(report).digest('hex') === review,
    'Exact independently verified fulfillment evidence is missing', EXIT.reject);
  return { source: url(source), dependent: url(dependent), runId, review };
}

function observeCorrection(c, entry, job, attempt, receipt) {
  const issue = readIssue(c);
  const events = blockedEvents(c).sort((a, b) => a.id - b.id);
  requireThat(new Set(events.map(event => event.id)).size === events.length &&
    events.every(event => event.id > 0 && Number.isFinite(Date.parse(event.created_at))), 'Ambiguous blocked event history', EXIT.transient);
  const index = events.findIndex(event => event.id === entry.holdEvent && event.event === 'labeled');
  const hold = events[index], next = events[index + 1], latest = events.at(-1);
  requireThat(index >= 0, 'Exact retained blocked event not found', EXIT.reject);
  requireThat(events.slice(index + 1).every((event, offset) => {
    const previous = events[index + offset];
    return event.event !== previous.event && Date.parse(event.created_at) >= Date.parse(previous.created_at);
  }) && blocked(issue) === (latest.event === 'labeled'), 'Blocked label and event history disagree', EXIT.transient);
  const observed = { diagnosis: correctionDigest([job.cause.key, attempt.check]), revision: issue.revision,
    hold: hold.id, latestHoldEvent: latest.id, requiredChecks: entry.checks };
  // A mutation can advance updatedAt. Keep the revision checked by the owning
  // workflow distinct from the revision eventually observed during readback.
  const proof = receipt?.claimed ? { ...observed, ...receipt.claimed.proof, observedRevision: issue.revision } : observed;
  if (entry.observedRelease !== undefined || receipt?.claimed && !entry.fulfillment) {
    if (next?.event === 'unlabeled' && (entry.observedRelease === undefined ? next.actor?.login === receipt.claimed.actor :
      next.id === entry.observedRelease)) {
      return { status: latest.id !== next.id ? 'superseded' : 'released',
        proof: { ...proof, removal: next.id, issueState: issue.state,
          historical: entry.observedRelease !== undefined } };
    }
    requireThat(entry.observedRelease === undefined, 'Pinned historical release not confirmed', EXIT.reject);
  }
  const deps = correctionDependencies(c);
  requireThat(deps.root.state === issue.state && deps.root.body !== undefined &&
    correctionDigest(deps.root.body) === issue.bodyDigest && deps.clear,
  'Native prerequisites are unresolved or issue reads disagree', EXIT.reject);
  const fulfillment = entry.fulfillment && fulfillmentProof(c, entry, issue, deps);
  if (fulfillment && issue.state === 'CLOSED' && issue.stateReason === 'COMPLETED') {
    requireThat(blocked(issue) && latest.id === hold.id, 'Original hold was not preserved', EXIT.reject);
    return { status: 'fulfilled', proof: { ...proof, fulfillment,
      dependencies: proof.dependencies ?? deps.digest, observedDependencies: deps.digest } };
  }
  if (receipt?.claimed) return { status: 'unconfirmed', reason: 'Earlier mutation not confirmed; never repeat it' };
  requireThat(!entry.observeOnly, 'Historical fulfillment not confirmed; no mutation authorized', EXIT.reject);
  requireThat(issue.state === 'OPEN' && blocked(issue) && latest.id === hold.id && !issue.rootCause &&
    !issue.labels.includes('deferred') && (fulfillment || (!c.experiment && !issue.labels.includes('experiment') &&
      !issue.labels.includes(upgradeLabel))), 'Issue is not eligible for ordinary recovery', EXIT.reject);
  requireThat(fulfillment || (!job.recoveryResolved && !attempt.verified && !job.closedCauseRetry &&
    !job.recovery?.retryClaimed && job.previousAction !== 'requeue'),
    'Retained incident has already used its retry or recovered', EXIT.reject);
  const actor = json(gh(c, ['api', 'user']))?.login;
  requireThat(fulfillment || (actor && hold.actor?.login === actor && !job.releaseClaimed &&
    (job.holdEvent === hold.id || (job.evidence.releasable && workflowHold(c, job.evidence, issue) === hold.id &&
      Number.isFinite(incidentTime(c, job.evidence)) && Date.parse(hold.created_at) <= incidentTime(c, job.evidence)))),
  'Blocked event does not belong to this RCA incident', EXIT.reject);
  const experiment = `${c.config.name}-experiment`;
  const experimentDag = ['yaml', 'yml'].some(ext => lstat(join(c.dags, `${experiment}.${ext}`))) ? experiment : c.config.name;
  if (experimentDag === experiment) registration(c.dags, experiment);
  const scope = { ...c, state: c.experimentState, dag: experimentDag };
  requireThat(!retainedDeferral(c) && !operatorHold(c) && !operatorHold(scope) && drained(c) && drained(scope),
    'An operator hold, reservation, or concurrent run prevents recovery', EXIT.reject);
  return { status: 'ready', actor, proof: { ...correctionReadiness(c, job, attempt, entry, issue, deps, hold), fulfillment } };
}

function reconcileCorrection(dags, entry) {
  const { lane, repo, issue, runId, kind, holdEvent, fulfillment } = entry;
  requireThat(id(lane) && repoSlug.test(repo) && typeof issue === 'string' && positive.test(issue) && id(runId) &&
    kinds.includes(kind) && Number.isSafeInteger(holdEvent) && holdEvent > 0 &&
    (entry.observedRelease === undefined || Number.isSafeInteger(entry.observedRelease) && entry.observedRelease > holdEvent) &&
    Array.isArray(entry.checks) && entry.checks.length && entry.checks.every(id) &&
    new Set(entry.checks).size === entry.checks.length && (!entry.observeOnly || fulfillment) &&
    (!fulfillment || [fulfillment.source, fulfillment.dependent].every(number => typeof number === 'string' && positive.test(number)) &&
      new Set([issue, fulfillment.source, fulfillment.dependent]).size === 3 && id(fulfillment.runId) &&
      [fulfillment.review, fulfillment.targetBody].every(digest => digestPattern.test(digest))),
  'Invalid retained correction case');
  const c = contextFor(dags, lane, lane, runId, issue, kind);
  requireThat(c.config.laneFile && c.config.repo.toLowerCase() === repo, 'Correction does not match registered lane');
  const path = jobPath(c);
  const key = correctionDigest(c.url);
  const record = join(c.queue, `correction-${key}.json`);
  return locked(`${record}.lock`, () => {
    let receipt = readJson(record) ?? { version: 1, issue: c.url, incident: c.identity };
    if (receipt.incident !== c.identity || ['released', 'superseded', 'fulfilled'].includes(receipt.status)) return;
    const save = result => { receipt = { ...receipt, ...result }; writeJson(record, receipt); };
    const suspend = reason => save({ status: receipt.claimed ? 'unconfirmed' : 'held', reason });
    try {
      const initial = readJson(path);
      const exactEscalation = job => job?.done === true && job.action === 'escalate_t3' && job.lane === lane &&
        job.dag === c.dag && job.runId === runId && job.issue === issue && job.kind === kind &&
        repoSlug.test(job.cause?.owner) && text(job.cause?.cause) && job.cause.key === hash(`${job.cause.owner}:${job.cause.cause}`);
      requireThat(exactEscalation(initial), 'Exact retained escalation is missing', EXIT.reject);
      locked(`${path}.lock`, () => withCause(c, initial.cause, () => {
        const job = readJson(path);
        requireThat(exactEscalation(job) && job.cause.key === initial.cause.key, 'Exact retained escalation changed', EXIT.reject);
        const { record: cause } = causeState(c, job.cause);
        const [attempt, duplicate] = cause.attempts.filter(row => row?.incident === incidentKey(c));
        requireThat(cause.owner === job.cause.owner && cause.cause === job.cause.cause && !duplicate &&
          attempt?.issueUrl === c.url && attempt.action === 'escalate_t3' && validateAttemptRecord(attempt.check).valid,
        'Escalation has no unique matching checked diagnosis', EXIT.reject);
        const reconcile = () => withDependencyLock(c.queue, () => {
          const get = () => observeCorrection(c, entry, job, attempt, receipt);
          const current = get();
          if (current.status !== 'ready') return save({ reason: undefined, ...current });
          // Do not write after a changed revision, graph, reservation, hold or proof.
          requireThat(correctionDigest(current) === correctionDigest(get()), 'Correction readback changed before mutation', EXIT.reject);
          save({ status: 'claimed', reason: undefined, claimed: { actor: current.actor, case: correctionDigest(entry), proof: current.proof } });
          // There is no safe retry after an ambiguous response. Future ticks
          // only read back the original effect. No enqueue or host replay.
          try { if (fulfillment) issueClose(c); else patchLabel(c, 'remove'); } catch { /* Read back below. */ }
          save(get());
        });
        if (entry.observedRelease !== undefined || entry.observeOnly || receipt.claimed) {
          if (receipt.claimed) requireThat(receipt.claimed.case === correctionDigest(entry), 'Claimed correction case changed', EXIT.reject);
          return reconcile();
        }
        for (const state of new Set([c.primaryState, c.experimentState])) directory(state, { create: true });
        locked(c.primaryState, () => c.primaryState === c.experimentState ? reconcile() :
          locked(c.experimentState, reconcile, true), true);
      }, false));
    } catch (error) {
      suspend(error.status === EXIT.reject ? error.message : 'Correction evidence unavailable or inconsistent');
    }
  });
}

const incidentHash = ({ dag, runId, kind }) => hash(`${dag}:${runId}:${kind}`); // Same identity as intakeKey.
const retainedHolds = queue => join(queue, 'retained-holds.json');

function heldIncidents(queue) {
  const holds = readJson(retainedHolds(queue));
  if (holds === undefined) return new Set();
  // Never fall back to replaying retained incidents.
  requireThat(holds?.version === 1 && Array.isArray(holds.incidents) && holds.incidents.every(key => digestPattern.test(key)),
    'Invalid retained incident holds');
  return new Set(holds.incidents);
}

// Take the snapshot before registering dag-rca, so an incident recorded while
// the service was off is held and everything after activation is fresh.
function holdRetained(dags) {
  requireThat(!['yaml', 'yml'].some(ext => lstat(join(dags, `dag-rca.${ext}`))), 'Hold retained incidents before registering dag-rca');
  const queue = join(dags, '.dag-rca');
  directory(queue, { create: true });
  return locked(join(queue, 'deferred.lock'), () => {
    const held = heldIncidents(queue);
    const hold = incident => {
      requireThat(id(incident?.dag) && id(incident.runId) && kinds.includes(incident.kind), 'Cannot identify a retained incident');
      held.add(incidentHash(incident));
    };
    for (const name of readdirSync(queue)) {
      if (/^job-[a-f0-9]{64}\.json$/.test(name)) hold(readJson(join(queue, name)));
      else if (/^planning-stop-[a-f0-9]{64}\.json$/.test(name)) hold({ ...readJson(join(queue, name)), kind: 'delivery_escalation' });
    }
    const deferred = join(gateDir(dags), 'deferred');
    for (const name of lstat(deferred) ? readdirSync(deferred) : []) {
      const { event } = readJson(join(deferred, name));
      // Reconciliation never retries a record without a retry identity.
      const owner = event?.retry ?? event?.outageNotice;
      if (owner) hold({ ...event, kind: owner.kind });
    }
    writeJson(retainedHolds(queue), { version: 1, at: new Date().toISOString(), incidents: [...held].sort() });
    emit({ held: held.size });
  });
}

// Pinned producers reject the central counter schema, so their own outage
// notice fails and replaces the recorded reason. Admit it here instead, once
// per DAG, kind and day. Returns false only while a safe retry is still owed.
// A refused notice gets its own record, so finishing or rewriting the intake
// record cannot drop it. Without `retry`, that record never enqueues intake.
const utcDay = at => new Date(at).toISOString().slice(0, 10);
const outageNoticePath = (c, at) => join(c.gate, 'deferred', `${hash(`outage-notice:${intakeKey(c)}:${utcDay(at)}`)}.json`);

function saveOutageNotice(c, { at, event: { retry, ...event }, reason }) {
  writeJson(outageNoticePath(c, at), { at, reason, event: { ...event, outageNotice: { lane: c.config.name, kind: c.kind } } });
}

function legacyOutageNotice(c, entry) {
  const { at, event, reason } = entry;
  if (event.cause !== 'rca.enqueue-unavailable' || reason !== 'invalid counter') return true;
  if (event.retry && lstat(outageNoticePath(c, at))) return true; // Its own record owns the retry.
  const day = utcDay(at);
  const outage = { repo: c.config.repo.toLowerCase(), dag: c.dag, runId: c.runId, cause: `${event.cause}:${c.dag}:${c.kind}:${day}` };
  try {
    const preview = previewNotice(c.gate, outage);
    if (preview.action === 'queue' && !preview.reason) return false; // Unreadable central counter.
    if (admit(c.gate, outage, { recordOnly: true }).action !== 'notify' || noticeAttempted(c.gate, outage)) return true;
    return notifyRun({ ...c, issue: undefined }, 'RCA intake unavailable',
      `Summary: ${preview.failures} runs of ${c.dag} could not start RCA on ${day} UTC. Their incidents were saved and dispatch retries them.\n` +
      preview.runs.map(run => `- run ${run}`).join('\n'), true, { required: true, gate: c.gate, event: outage, attempt: {
        cause: { evidence: 'The producer could not enqueue dag-rca, and its pinned gate rejected the counter schema' },
        change: 'Retained each handoff for reconciliation', replay: `RCA intake failed for ${c.dag} run ${c.runId}` } });
  } catch (error) {
    console.error(`dag-rca outage notice: ${error.message}`);
    if (maybe(() => noticeAttempted(c.gate, outage), false)) return true; // An ambiguous start is never repeated.
    if (event.retry) saveOutageNotice(c, entry);
    return false;
  }
}

function reconcile(dags, corrections = []) {
  const queue = join(dags, '.dag-rca');
  if (!lstat(queue)) return;
  const held = heldIncidents(queue);
  const names = readdirSync(queue).sort();
  const jobs = names.filter(name => /^job-[a-f0-9]{64}\.json$/.test(name)).map(name => join(queue, name));
  const diagnosisSweep = new Set();
  // Submit intake before anything that waits on GitHub or a model.
  const deferred = join(gateDir(dags), 'deferred');
  let deferredFailures = 0;
  const exhausted = [];
  locked(join(queue, 'deferred.lock'), () => {
    for (const name of lstat(deferred) ? readdirSync(deferred) : []) {
      if (!/^[a-f0-9-]+\.json$/.test(name)) continue;
      const path = join(deferred, name);
      let dag;
      try {
        const entry = readJson(path);
        const { event, at, reason } = entry;
        dag = event?.dag;
        const retry = event?.retry ?? event?.outageNotice;
        if (!retry || (retry.lane && !id(retry.lane)) || !id(dag) || !id(event.runId) || !kinds.includes(retry.kind) ||
            held.has(incidentHash({ ...event, kind: retry.kind }))) continue;
        const issue = event.issue ? String(event.issue) : undefined;
        if (issue && !positive.test(issue)) continue;
        const c = contextFor(dags, retry.lane, dag, event.runId, issue, retry.kind);
        if (event.outageNotice) {
          if (legacyOutageNotice(c, entry)) rmSync(path);
          continue;
        }
        if (dag === 'dag-rca') {
          if (!getHandoff(c)) writeHandoff(c, retry, at);
          if (notifySelfFailure(c, { ...event, repo: c.config.repo.toLowerCase(), cause: 'rca.workflow-failed' }, reason)) rmSync(path);
          continue;
        }
        if (retainedDeferral(c)) {
          rmSync(path);
          continue;
        }
        if (retry.writeHandoff && !getHandoff(c)) writeHandoff(c, retry, at);
        const noticed = legacyOutageNotice(c, entry);
        const finish = () => {
          if (!noticed) saveOutageNotice(c, entry);
          rmSync(path, { force: true });
        };
        const job = readJson(jobPath(c));
        if (job?.done || recordedFix(job, jobAttempt(c, job))) {
          finish();
          continue;
        }
        if (job?.action === 'escalate_t3') continue;
        let intake = event.analysisFailure ? recordAnalysisFailure(c, event.analysisFailure, event.analysisOutage === true,
          event.analysisWork ? failedFixEvidence(c, job, event.analysisWork, event.analysisArtifacts) : undefined) : readJson(intakePath(c));
        if (intake?.enqueued && intake.runId) {
          // Older handoffs can already have an intake receipt for a child that
          // failed without writing an incident-scoped failure record.
          const child = history('dag-rca', ['--run-id', intake.runId]).find(row => row.runId === intake.runId);
          if (child && failed(child.status)) intake = recordAnalysisFailure(c, child.runId, recordedAnalysisOutage(child.runId));
          else if (child && (/^(success|succeeded)$/i.test(String(child.status)) || child.status === 4)) {
            finish();
            continue;
          } else continue;
        }
        if (intake?.failedRuns?.length >= analysisLimit) {
          exhausted.push({ c, intake, path, finish });
          continue;
        }
        const retrying = intake?.failedRuns?.length || intake?.outageRetries;
        if (!retry.enqueued || retrying) enqueueAnalysis(c);
        if (!retrying) finish();
      } catch (error) {
        // A failed retry of dispatch's own incident must not create another
        // dispatch failure every sweep. Keep it durable and log the error.
        if (dag !== 'dispatch' && dag !== 'dag-rca') deferredFailures++;
        console.error(`dag-rca deferred reconciliation (${name}): ${error.message}`);
      }
    }
  });
  for (const entry of corrections) {
    try { reconcileCorrection(dags, entry); }
    catch (error) { console.error(`dag-rca corrected escalation: ${error.message}`); }
  }
  for (const name of names.filter(name => /^planning-stop-[a-f0-9]{64}\.json$/.test(name))) {
    try {
      const path = join(queue, name);
      const stop = readJson(path);
      if (!stop || stop.done || held.has(incidentHash({ ...stop, kind: 'delivery_escalation' }))) continue;
      const c = contextFor(dags, stop.lane, stop.dag, stop.runId, stop.issue, 'delivery_escalation');
      planningStop(c, path);
    } catch (error) { console.error(`dag-rca planning stop: ${error.message}`); }
  }
  for (const name of names.filter(name => postLandRecordName.test(name))) {
    try {
      const stop = readJson(join(queue, name));
      if (!postLandPending(stop)) continue;
      const c = contextFor(dags, stop.lane, stop.dag, stop.runId, stop.issue, 'delivery_escalation');
      finishPostLand(c, undefined, { reconcile: true });
    } catch (error) { console.error(`dag-rca manual post-land handoff: ${error.message}`); }
  }
  // An exhausted analysis can start a diagnosis, so it must not delay intake.
  for (const { c, intake, path, finish } of exhausted) {
    try { if (stopFailedAnalysis(c, intake)) finish(); }
    catch (error) {
      deferredFailures++;
      console.error(`dag-rca deferred reconciliation (${basename(path)}): ${error.message}`);
    }
  }
  // Jobs can wait on GitHub or a model until dispatch stops the sweep. Start
  // after the last one attempted so a slow job cannot starve those behind it.
  const cursor = join(queue, 'sweep-cursor.json');
  const last = maybe(() => readJson(cursor))?.job ?? '';
  const after = jobs.filter(path => basename(path) > last);
  for (const path of [...after, ...jobs.slice(0, jobs.length - after.length)]) {
    try {
      const job = readJson(path);
      if (!job || held.has(incidentHash(job)) || (job.done && !['pending', 'reported'].includes(job.recoveryStatus) &&
          (job.action !== 'escalate_t3' || job.stopNoticeDone || job.recoveryResolved || job.recoveryStatus === 'resolved'))) continue;
      const c = contextFor(dags, job.lane, job.dag, job.runId, job.issue, job.kind);
      if (jobPath(c) !== path || retainedDeferral(c)) continue;
      writeJson(cursor, { job: basename(path) });
      if (job.done) {
        reconcileLegacyStop(c, path);
        continue;
      }
      const attempt = jobAttempt(c, job);
      if (!validateAttemptRecord(attempt?.check).valid) {
        const reason = 'Retained RCA job lacks a checked attempt';
        apply(c, job.evidence ?? {}, job.verdict, job.work, { terminal: {
          reason, check: { cause: { evidence: reason }, change: 'Stopped reconciliation of the incomplete job',
            replay: 'No valid attempt record was found for this incident' },
        } });
        continue;
      }
      const hasPR = recordedFix(job, attempt);
      if (!hasPR && job.action === 'fix_pr') continue;
      withCause(c, job.cause, () => {
        const current = readJson(path);
        if (current.cause.key === job.cause.key && current.work === job.work) {
          processJob(c, current, { phase: 'reconcile', nonBlocking: true, diagnosisSweep });
        }
      }, false);
    } catch (error) { console.error(`dag-rca reconciliation: ${error.message}`); }
  }
  recoverLegacyRepairs(dags, jobs, held);
  requireThat(!deferredFailures, `Deferred RCA reconciliation failed for ${deferredFailures} incident(s)`, EXIT.transient);
}

function reconcileExclusions(dags, suspended) {
  requireThat(Array.isArray(suspended) && suspended.every(text), 'Missing dispatch suspension snapshot', EXIT.transient);
  const queue = join(dags, '.dag-rca');
  directory(queue, { create: true });
  const path = join(queue, 'stranded-exclusions.json');
  return locked(`${path}.lock`, () => {
    const lanes = new Map();
    const registrations = new Map();
    const activeDirs = new Map();
    for (const file of readdirSync(dags).sort()) {
      const dag = /^([\w-]+)\.ya?ml$/.exec(file)?.[1];
      if (!dag) continue;
      const registered = maybe(() => realpathSync(join(dags, file)));
      if (!registered) continue;
      const dir = dirname(registered);
      if (basename(dir) !== '.dagu') continue;
      registrations.set(dag, dir);
      // Same primary naming as dispatch. Secondary registrations can own an
      // RCA job, but cannot activate or duplicate their repository's census.
      if (dag !== basename(dirname(dir)) || suspended.includes(dag) ||
          (!lstat(join(dir, 'lane.env')) && !lstat(join(dir, 'next-issue.sh')))) continue;
      const { config, state, experimentState } = load(dags, dag);
      activeDirs.set(dir, { ...config, state, experimentState });
      if (!lanes.has(config.repo.toLowerCase())) lanes.set(config.repo.toLowerCase(), config);
    }
    const ownedIssues = withQueue(queue, () => {
      const owned = new Set();
      // A lane that escalates by itself keeps a receipt for each issue it handed to Pones.
      for (const config of activeDirs.values()) {
        for (const state of new Set([config.state, config.experimentState])) {
          const receipts = join(state, 'incidents');
          for (const name of lstat(receipts) ? readdirSync(receipts) : []) {
            const issue = /^([1-9]\d*)\.l3\.json$/.exec(name)?.[1];
            if (issue) owned.add(`https://github.com/${config.repo.toLowerCase()}/issues/${issue}`);
          }
        }
      }
      for (const file of readdirSync(queue).filter(name => /^(?:job|planning-stop)-[a-f0-9]{64}\.json$/.test(name) || postLandRecordName.test(name))) {
        const job = readJson(join(queue, file));
        const config = activeDirs.get(registrations.get(job?.dag));
        if (!config || job.lane !== config.name || !positive.test(job.issue ?? '') ||
            job.closed || job.recoveryResolved || job.recoveryStatus === 'resolved') continue;
        if (postLandRecordName.test(file) || !job.done || job.action === 'escalate_t3' || file.startsWith('planning-stop-') ||
            ['pending', 'reported'].includes(job.recoveryStatus)) {
          owned.add(`https://github.com/${config.repo.toLowerCase()}/issues/${job.issue}`);
        }
      }
      return owned;
    });
    const census = [...lanes.values()].flatMap(config => strandedIssues(config, ownedIssues)).sort((a, b) => a.url.localeCompare(b.url));
    reconcileExclusionDigest(path, census, (sequence, body, observeOnly) => recoveryStatusNotice({ queue,
      config: load(dags, 'dispatch').config, identity: `stranded-exclusions:${sequence}` }, 'digest', body,
      { subject: 'digest:stranded-exclusions', title: 'Issues bloqueados sin recuperación asignada', observeOnly }));
  });
}

function enqueueIncident(dags, values) {
  const { lane, dag, 'run-id': runId, issue, kind, stage } = values;
  requireThat(id(dag) && id(runId) && (!issue || positive.test(issue)) && kinds.includes(kind) && text(stage),
    'rca enqueue [--lane FILE] --dag DAG --run-id ID [--issue NUM] --kind KIND --stage STAGE [--releasable] [--detail TEXT]');
  requireThat(dag !== 'dag-rca', 'Use rca fallback for failures of dag-rca itself');
  const c = contextFor(dags, undefined, dag, runId, issue || undefined, kind);
  if (lane) requireThat(c.config.laneFile && realpathSync(lane) === realpathSync(c.config.laneFile), 'RCA lane does not match registration');
  if (retainedDeferral(c)) return;
  const intake = () => {
    if (!getHandoff(c)) writeHandoff(c, values);
    try {
      enqueueAnalysis(c);
    } catch (error) {
      deferRcaOutage(c, c.gate, kind, values.detail, stage, values.releasable === true, error.message);
    }
  };
  directory(c.queue, { create: true });
  return locked(join(c.queue, 'deferred.lock'), intake);
}

function escalationRouteKey(config) {
  requireThat(config.laneFile, 'Technical RCA requires a registered lane.env');
  // Match the launcher's loadLane path, not the minimal registration identity.
  const { piModel, piEffort, instanceId } = resolveEscalationRoute(loadLane(config.laneFile, { REPO_ROOT: config.root }));
  return [piModel, piEffort, instanceId];
}

export function rca(args) {
  const { values, positionals: [cmd, ...extra] } = options(args, {
    work: { type: 'string' }, artifacts: { type: 'string' }, snapshot: { type: 'string' }, repo: { type: 'string' }, lane: { type: 'string' }, dag: { type: 'string' },
    'run-id': { type: 'string' }, issue: { type: 'string' }, kind: { type: 'string' }, stage: { type: 'string' },
    detail: { type: 'string' }, releasable: { type: 'boolean' }, 'route-review': { type: 'boolean' }, corrections: { type: 'string' }, suspended: { type: 'string' },
  }, true);
  requireThat(!extra.length && ['enqueue', 'hold-retained', 'reconcile', 'reconcile-exclusions', 'check-escalation', 'checkout', 'collect', 'plan', 'requeue', 'file-issue', 'issue-hygiene',
    'enroll-credential', 'escalate-t3', 'fix-pr', 'verify', 'rereview-retained', 'fallback',
    'workspace-init', 'workspace-finish', 'restore'].includes(cmd), 'rca COMMAND [--work DIR]');
  const dags = process.env.DAGU_DAGS_DIR || join(process.env.DAGU_HOME || join(process.env.HOME ?? '', '.dagu'), 'dags');
  if (cmd === 'enqueue') return void enqueueIncident(dags, values);
  if (cmd === 'hold-retained') return holdRetained(dags);
  if (cmd === 'reconcile') {
    const cases = values.corrections ? readJson(resolve(values.corrections)) : [];
    requireThat(Array.isArray(cases) && new Set(cases.map(entry => `${entry?.repo}#${entry?.issue}`)).size === cases.length,
      'Expected unique retained correction cases');
    return reconcile(dags, cases);
  }
  if (cmd === 'reconcile-exclusions') return reconcileExclusions(dags, json(values.suspended ?? 'null'));
  if (cmd === 'check-escalation') {
    requireThat(id(values.dag), 'rca check-escalation --dag DAG');
    const { config } = load(dags, values.dag);
    const [model, effort, instanceId] = escalationRouteKey(config);
    return emit({ dag: values.dag, lane: config.name, model, effort, instanceId });
  }
  const artifacts = values.artifacts ? resolve(values.artifacts) : undefined;
  if (cmd === 'restore') {
    const snapshot = values.snapshot ? resolve(values.snapshot) : latestRcaSnapshot(artifacts);
    requireThat(snapshot && values.work && !lstat(resolve(values.work)), 'Use rca restore --snapshot DIR (or --artifacts DIR) --work NEW_DIR');
    return restoreRcaWorkspace(resolve(values.work), snapshot);
  }
  const work = artifacts ? rcaWorkPath(resolve(dags), artifacts) : resolve(values.work ?? '.');
  if (cmd === 'workspace-init' || cmd === 'workspace-finish') {
    requireThat(artifacts && !values.work, 'RCA workspace lifecycle requires --artifacts DIR');
    if (cmd === 'workspace-init') return restoreRcaWorkspace(work, latestRcaSnapshot(artifacts));
    return finishRcaWorkspace(work, artifacts, process.env.RCA_VERDICT_FILE);
  }
  if (artifacts) process.env.RCA_WORK = work;
  const evidence = join(work, 'evidence.json');
  const plan = join(work, 'plan.json');
  if (cmd === 'checkout') return emit(checkout(work, readEvidence(evidence), values.repo));
  const routed = values['route-review'] ? { analyst_model: '' } : {};
  const { LANE: lane, DAG: dag, RUN_ID: runId, ISSUE: issue = '', KIND: kind } = process.env;
  if (cmd === 'fallback' && values.dag === 'dag-rca') {
    const child = values['run-id'];
    if (id(child) && (!lane || id(lane)) && id(dag) && dag !== 'dag-rca' && id(runId) &&
        (!issue || positive.test(issue)) && kinds.includes(kind)) {
      const outage = analysisOutage(process.env.RCA_ANALYZE_EXIT);
      const c = maybe(() => contextFor(dags, lane, dag, runId, issue || undefined, kind));
      if (!c) {
        recordDeferredIncident(gateDir(dags), { dag, runId, issue, retry: { lane, kind }, analysisFailure: child,
          analysisOutage: outage }, 'The failing RCA incident registration is unavailable');
        return;
      }
      const intake = deferAnalysisFailure({ ...c, artifacts }, child, outage, work);
      if (!outage && intake?.failedRuns?.length >= analysisLimit) stopFailedAnalysis(c, intake);
    } else deferSelfFailure(dags, values);
    return;
  }
  if (![lane, dag, runId, issue, kind].some(Boolean)) {
    if (cmd === 'collect') return emit({ analyze: 'no', missing: 'no', work, bin: kitBin, ...routed });
    if (cmd === 'plan') return emit({ route: 'noop', reviewer_model: values['route-review'] ? '' : undefined });
    if (cmd === 'fallback') return;
  }
  const valid = (!lane || id(lane)) && id(dag) && id(runId) && (!issue || positive.test(issue)) && kinds.includes(kind);
  if (cmd === 'fallback' && !valid) {
    return void recordDeferredIncident(gateDir(dags), { lane, dag, runId, issue, kind }, 'invalid RCA incident parameters');
  }
  requireThat(valid, 'Invalid RCA lane, DAG, run, issue, or kind');
  let c;
  try {
    c = contextFor(dags, lane, dag, runId, issue || undefined, kind);
  } catch (error) {
    if (cmd !== 'fallback') throw error;
    return void recordDeferredIncident(gateDir(dags),
      { dag, runId, issue: issue ? Number(issue) : undefined, retry: { lane, kind } }, error.message);
  }
  const { identity } = c;
  c = { ...c, artifacts };
  const retained = retainedDeferral(c);
  if (retained) {
    withQueue(c.queue, () => saveHistory(c, { diagnosis: 'expected INCONCLUSIVE; deferred', deferral: retained }));
    if (cmd === 'collect') return emit({ analyze: 'no', missing: 'no', work, bin: kitBin, ...routed });
    if (cmd === 'plan') return emit({ route: 'noop', reviewer_model: values['route-review'] ? '' : undefined });
    return;
  }
  if (cmd === 'collect') {
    directory(work, { create: true });
    const e = Object.assign(collect(c), { analyze: false, fixGateUnavailable: undefined, retainedReview: undefined, previousFix: undefined });
    const pending = maybe(() => readJson(jobPath(c)));
    const retryFix = needsNewFix(c, pending, work);
    e.analyze = e.issue?.state !== 'CLOSED' && !pending?.done && (!pending?.verdict || retryFix);
    if (e.analyze) {
      const earlier = readJson(intakePath(c))?.previousFix;
      e.previousFix = retryFix && earlier?.checkout !== join(pending.work, 'checkout') ?
        failedFixEvidence(c, pending, pending.work) : earlier && { ...earlier,
          snapshot: latestRcaSnapshot(earlier.artifacts ?? (retryFix ? pending.artifacts : undefined)) ?? earlier.snapshot };
    }
    if (e.analyze && !resolveFixGate(e.owningRepo)) {
      const reason = missingFixGate(e.owningRepo.repo);
      e.fixGateUnavailable = reason;
      atomicWrite(join(work, 'decision-packet.txt'), packet(c, e, undefined, reason));
      console.error(reason);
    }
    if (values['route-review'] && c.experiment && e.analyze) {
      e.retainedReview = retainedReviewRoutes(c);
      routed.analyst_model = e.retainedReview.analyst ?? '';
    }
    writeEvidence(evidence, e);
    writeBrief(work, e, c.dag);
    withQueue(c.queue, () => saveHistory(c, { stage: e.stage, logFiles: e.logFiles,
      missingIncident: e.missingIncident, incidentGaps: e.incidentGaps,
      fixGateUnavailable: e.fixGateUnavailable, collectedAt: new Date().toISOString() }));
    return emit({ analyze: e.analyze ? 'yes' : 'no', missing: e.missingIncident.length ? 'yes' : 'no', work, bin: kitBin, ...routed });
  }
  const e = maybe(() => readEvidence(evidence));
  const saved = maybe(() => readJson(plan));
  // The DAG supplies its stdout log; standalone CLI callers can supply a work file.
  const verdictFile = process.env.RCA_VERDICT_FILE ?? join(work, 'verdict.json');
  if (cmd === 'fallback') {
    const handoff = maybe(() => getHandoff(c));
    const incident = e?.identity === identity ? e : { stage: handoff?.stage ?? 'unknown', detail: excerpt(handoff?.detail), releasable: handoff?.releasable };
    const verdict = saved?.identity === identity ? saved.verdict : e?.identity === identity ?
      maybe(() => parseVerdict(readFile(verdictFile, 16384), e, c.kind)) : undefined;
    return void apply(c, incident, verdict, work, { fallback: true });
  }
  requireThat(e?.identity === identity, 'RCA evidence is missing or belongs to another event');
  if (cmd === 'plan') {
    const emitRoute = (route, model = undefined) => emit({ route, reviewer_model: model ?? (values['route-review'] ? '' : undefined) });
    const job = maybe(() => readJson(jobPath(c)));
    const pending = needsNewFix(c, job, work) ? undefined : job;
    let verdict = pending?.verdict;
    if (verdict == null && e.analyze !== false) {
      // An unavailable verdict can be deferred; a readable invalid verdict must report its contract error.
      const source = maybe(() => readFile(verdictFile, 16384));
      if (source !== undefined) verdict = parseVerdict(source, e, c.kind);
    }
    const cause = pending?.cause ?? causeIdentity(c, e, verdict);
    requireThat(pending || e.issue?.state === 'CLOSED' || checkedAttempt(e, verdict) || recoveryAdmission(c)?.kind === 'operator',
      'Missing or invalid checked RCA attempt', EXIT.malformed);
    const result = { identity, verdict, retainedInput: undefined,
      ...(pending?.done || recordedFix(pending, jobAttempt(c, pending)) ? { route: 'noop' } :
      pending ? { route: pending.action === 'enroll_credential' ? 'requeue' : pending.action, reason: pending.reason } : decision(c, e, verdict, cause, work)) };
    if (result.route === 'fix_pr') {
      try {
        const fix = readJson(join(work, 'checkout.json'));
        requireThat(fix?.path === join(work, 'checkout') && fix.repo === cause.owner && oid.test(fix.baseCommit), 'Missing isolated fix checkout');
        const gate = resolveFixGate(owningLane(e, fix.repo), fix.path);
        if (!gate) {
          const reason = missingFixGate(fix.repo);
          atomicWrite(join(work, 'decision-packet.txt'), packet(c, e, verdict, reason));
          console.error(reason);
          e.fixGateUnavailable = reason;
          writeEvidence(evidence, e);
          const reviewed = decision(c, e, verdict, cause, work);
          writeJson(plan, { ...result, ...reviewed });
          return emitRoute(reviewed.route);
        }
        // Persist the candidate before the gate; a rejected gate must leave a
        // diagnosis for the retry, but must never make it deliverable.
        apply(c, e, verdict, work, { preparedFix: result });
        const head = cleanHead(fix.path);
        const branch = git(fix.path, ['branch', '--show-current']);
        requireThat(head !== fix.baseCommit && id(branch) && branch.startsWith('rca-'), 'Expected a committed fix on an RCA branch');
        git(fix.path, ['merge-base', '--is-ancestor', fix.baseCommit, head]);
        runFixGate(gate, c, work, fix, head, branch);
        const diff = git(fix.path, ['diff', '--no-ext-diff', fix.baseCommit, head, '--']);
        writeFileSync(join(work, 'qa-input.txt'), `Commit: ${head}\nGate evidence: gate-result.json and gate.log\n\n${diff}\n`);
        writeDeliveryIssue(c, verdict, fix.repo, work);
      } catch (error) {
        writeJson(plan, { ...result, failure: error.message });
        throw error;
      }
    }
    let reviewerModel;
    if (result.route === 'rereview_retained') {
      result.retainedInput ??= pending?.retainedInput ?? readJson(join(work, 'retained-input.json'));
      requireThat(result.retainedInput, 'Missing planned retained review evidence');
      const { path, digest, outcome } = result.retainedInput;
      writeJson(join(work, 'retained-input.json'), { path, digest, outcome });
      reviewerModel = e.retainedReview?.reviewer ?? pending?.reviewerModel;
      requireThat(!values['route-review'] || reviewerModel, 'Missing independent retained reviewer route', EXIT.unavailable);
    }
    writeJson(plan, { ...result, reviewerModel });
    return emitRoute(result.route, reviewerModel);
  }
  const action = cmd === 'verify' ? 'fix_pr' : cmd.replaceAll('-', '_');
  requireThat(saved?.identity === identity && saved.route === action && !saved.failure, 'RCA action does not match the plan');
  if (cmd === 'verify') {
    const path = jobPath(c);
    const { cause } = readJson(path);
    return void withCause(c, cause, () => {
      const job = readJson(path);
      if (job.work === work) processJob(c, job, { phase: 'verify' });
    });
  }
  const input = action === 'rereview_retained' ? saved.retainedInput ?? readJson(join(work, 'retained-input.json')) : undefined;
  requireThat(action !== 'rereview_retained' || input, 'Missing planned retained review evidence');
  return void apply(c, e, saved.verdict, work, { retainedInput: input });
}
