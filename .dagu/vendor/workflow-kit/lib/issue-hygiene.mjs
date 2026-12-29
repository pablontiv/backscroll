import { createHash, randomUUID } from 'node:crypto';
import { readdirSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { acceptanceLines, issueBodyLimit, issueShapeErrors, parseSections } from './issue-shape.mjs';
import { acceptancePlan } from './acceptance-plan.mjs';
import { github, issueStatus, nativeLinks, prerequisiteDeclarations, splitCutover, splitCutoverLine } from './prerequisites.mjs';
import { dagu, remoteDagu } from './dagu.mjs';
import { emit, json, loadLane, readFile, readJson, writeJson } from './lane.mjs';
import { checked, directory, EXIT, identifier, locked, lstat, options, requireThat, text } from './runtime.mjs';

const issueCreateSplit = fileURLToPath(new URL('../../factory/src/issue-create-split.mjs', import.meta.url));
const issueUrl = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/issues\/[1-9]\d*$/;
// The operator-confirmed template rollout edge (#2407). Keep this usable by
// the installed kit: neither issue prose nor a model can redefine the pair.
export const templateRolloutPrerequisite = Object.freeze(['a4s', '2318', 'a4s', '2381']);
export function templateRolloutInput(url) {
  const [lane, issue, owner, input] = templateRolloutPrerequisite;
  if (url === `https://github.com/pablontiv/${lane}/issues/${issue}`) return `https://github.com/pablontiv/${owner}/issues/${input}`;
}
const priorities = ['Urgent', 'High', 'Medium', 'Low'];
const ghEnv = { ...process.env, GH_PROMPT_DISABLED: '1' };
const gh = (args, input = undefined, quiet = false) => checked('gh', args, EXIT.transient, { env: ghEnv, input,
  stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', quiet ? 'pipe' : 'inherit'] });
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const revision = issue => digest([issue.number, issue.title, issue.body, issue.updatedAt]);
const urlFor = (config, number) => `https://github.com/${config.repo}/issues/${number}`;
const stateDir = config => join(config.state, 'issue-hygiene');
const receiptPath = (config, number) => join(stateDir(config), `${number}.json`);
const receipt = (config, number) => readJson(receiptPath(config, number));
const reserved = (config, number) => [config.state, config.experimentState].some(state =>
  lstat(join(state, 'reservations', String(number))));
const recorded = (record, issue) => record && (record.status === 'applying' || record.revision === revision(issue));
const splitContent = ({ title, body }) => digest([title, body]);

function* pendingSplits(config) {
  if (!lstat(stateDir(config))) return;
  for (const file of readdirSync(stateDir(config)).filter(name => /^[1-9]\d*\.json$/.test(name))) {
    const number = Number(file.slice(0, -5));
    const record = receipt(config, number);
    if (record?.status === 'applying' && record.split?.token) yield [number, record];
  }
}

function census(config, quiet = false) {
  const pages = json(gh(['api', '--hostname', 'github.com', '--paginate', '--slurp',
    `repos/${config.repo}/issues?state=open&per_page=100`], undefined, quiet));
  requireThat(Array.isArray(pages) && pages.length && pages.every(Array.isArray), 'Invalid open issue census', EXIT.transient);
  const seen = new Set();
  return pages.flat().flatMap(issue => {
    if (issue?.pull_request) return [];
    requireThat(issue?.state === 'open' && Number.isSafeInteger(issue.number) && issue.number > 0 && !seen.has(issue.number) &&
      text(issue.title) && (issue.body === null || typeof issue.body === 'string') && text(issue.updated_at), 'Malformed open issue', EXIT.transient);
    seen.add(issue.number);
    if (!text(issue.user?.login) || issue.user.type === 'Bot' || /\[bot\]$/i.test(issue.user.login) ||
        (/^dependency dashboard$/i.test(issue.title) && /renovate/i.test(issue.user.login))) return [];
    return [{ number: issue.number, title: issue.title, body: issue.body ?? '', updatedAt: issue.updated_at }];
  });
}

function noTestsRule(config) {
  const path = join(config.root, 'docs', 'constraints.md');
  if (!lstat(path)) return null;
  // Recognize a lane-wide declaration, not mentions of tests in checks or issues.
  const prohibition = /^(?:the (?:repository|repo|lane) has )?no tests(?=$|[.,:]|\s+except\b)|^(?:add no(?: other)?|do not add(?: any)?) test files?(?=$|[.,]|\s+(?:or|except|unless)\b)/i;
  return readFile(path).split(/\r?\n/).map(line => line.trim().replace(/^[-*+]\s+/, ''))
    .find(line => prohibition.test(line)) ?? null;
}

function candidates(config, rule, quiet = false) {
  // Bound each model call, always admitting the first candidate so that a
  // particularly long legacy body can still be rewritten or kept.
  const batch = [];
  let bytes = 0;
  for (const issue of census(config, quiet)) {
    const errors = [...issueShapeErrors(issue.body), ...acceptancePlan(issue.body).findings];
    // Split parts already passed Planning. Do not rewrite their cutover
    // metadata, including while a prior split is still being resumed.
    if (issue.body.startsWith('<!-- a4s-split-cutover:') ||
        (issue.body.startsWith('<!-- a4s-issue-create:') && issue.body.includes('\n<!-- a4s-split-source:'))) continue;
    if ((!rule && !errors.length) || reserved(config, issue.number) || recorded(receipt(config, issue.number), issue)) continue;
    bytes += Buffer.byteLength(issue.body);
    if (batch.length && (batch.length === 12 || bytes > 128 * 1024)) break;
    batch.push({ ...issue, errors });
  }
  return batch;
}

function keys(obj, ...expected) {
  return obj && typeof obj === 'object' && !Array.isArray(obj) && Object.keys(obj).length === expected.length &&
    expected.every(key => Object.hasOwn(obj, key));
}
// Targeted hygiene uses the lane's primary state, not the incident's retention root.
const rcaRequestPath = (primaryState, number) => join(primaryState, 'rca', 'hygiene', `${number}.json`);

// Older digest-only receipts do not prove the proposed edit passed this guard.
const scopeVersion = 1;
const scopeDiagnostic = 'Targeted issue hygiene may not change execution scope or expected results; edit only the existing checklist procedure';
const rejections = new Map([
  ['stale', 'Issue changed since targeted hygiene collected its snapshot'],
  ['readback', 'Targeted hygiene edit did not match the issue readback'],
]);
const references = body => body.match(/https?:\/\/[^\s)>]+|#[1-9]\d*/g) ?? [];

// Lane-owned parsers can assign meaning to any exact body line. Rather than
// enumerate their declarations, freeze every line, heading and line ending
// except the procedure of an existing, unfenced acceptance checklist item.
function executionScope(body) {
  const procedures = new Set(acceptanceLines(parseSections(body)).filter(({ check }) => check).map(({ number }) => number));
  return JSON.stringify([references(body), body.split(/(\r\n?|\n)/).map((line, i) => {
    if (i % 2 !== 0 || !procedures.has(i / 2 + 1) || /<!--|-->|<\/?[a-z]/i.test(line)) return line;
    const procedure = /^( {0,3}[-*+][ \t]+\[[ xX]\][ \t]+)\S.*([ \t]Expected:[ \t]+\S.*)$/.exec(line);
    return procedure ? procedure.slice(1) : line;
  })]);
}

// Escalation retains its stricter checklist procedure contract.
function l1Scope(body) {
  const lines = body.split(/\r?\n/);
  let criteria = false;
  return JSON.stringify([references(body), lines.map(line => {
    if (/^##\s/.test(line)) criteria = line === '## Acceptance criteria';
    return criteria ? line.replace(/^(\s*- \[[ xX]\] )\S.*?( Expected: .+)$/, '$1$2') : line;
  })]);
}

function parsePlan(snapshot, input, finalize = false) {
  let plan;
  try { plan = JSON.parse(input); } catch { throw new Error('plan.json is not valid JSON'); }
  const numbers = new Set(snapshot.issues.map(issue => issue.number));
  const body = value => text(value) && !issueShapeErrors(value).length;
  requireThat(Array.isArray(plan) && plan.length === numbers.size, 'Expected one plan entry per snapshot issue', 1);
  for (const [index, entry] of plan.entries()) {
    requireThat(numbers.delete(entry?.number), 'Unexpected or repeated issue number in plan', 1);
    if (snapshot.rcaRequest) requireThat(['keep', 'edit'].includes(entry.action), 'RCA hygiene must preserve the original issue', 1);
    const base = ['number', 'action'];
    if (entry.action === 'edit' && keys(entry, ...base, 'body') && typeof entry.body === 'string' && entry.body.length > issueBodyLimit) {
      const diagnostic = `Invalid edit for #${entry.number}: body has ${entry.body.length} characters; maximum is ${issueBodyLimit}`;
      // The correction budget is spent. For a targeted handoff, return the
      // existing no-change outcome rather than truncating criteria or failing the DAG.
      requireThat(finalize && snapshot.rcaRequest && snapshot.issues.length === 1, diagnostic, 1);
      console.error(`${diagnostic}; keeping the original issue after correction`);
      plan[index] = { number: entry.number, action: 'keep' };
      continue;
    }
    const valid = entry.action === 'keep' ? keys(entry, ...base) :
      entry.action === 'edit' ? keys(entry, ...base, 'body') && body(entry.body) :
      entry.action === 'close' ? keys(entry, ...base, 'comment') && text(entry.comment) && entry.comment.length <= 2500 :
      entry.action === 'split' && keys(entry, ...base, 'parts') && Array.isArray(entry.parts) && entry.parts.length >= 2 &&
        entry.parts.every(part => keys(part, 'title', 'body') && text(part.title) && part.title.length <= 256 &&
          !/[\r\n\0]/.test(part.title) && body(part.body)) && new Set(entry.parts.map(part => part.title.trim())).size === entry.parts.length;
    requireThat(valid, `Invalid ${['keep', 'edit', 'split', 'close'].includes(entry.action) ? entry.action : 'action'} for #${entry.number}`, 1);
    if (entry.action === 'edit' && snapshot.rcaRequest) {
      const original = snapshot.issues.find(issue => issue.number === entry.number).body;
      if (snapshot.rcaRequest.id.endsWith('-l1')) {
        requireThat(l1Scope(original) === l1Scope(entry.body), 'L1 hygiene may only adapt the procedure of existing criteria', 1);
      }
      requireThat(executionScope(original) === executionScope(entry.body), scopeDiagnostic, 1);
    }
  }
  return plan;
}

const planningQuery = `query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) { issue(number: $number) {
    url state updatedAt
    issueType { name } milestone { title }
    assignees(first: 100) { totalCount pageInfo { hasNextPage } nodes { login } }
    labels(first: 100) { totalCount pageInfo { hasNextPage } nodes { name } }
    issueFieldValues(first: 100) { totalCount pageInfo { hasNextPage }
      nodes { ... on IssueFieldSingleSelectValue { name field { ... on IssueFieldSingleSelect { name } } } } }
    blockedBy(first: 100) { totalCount pageInfo { hasNextPage } nodes { url } }
    blocking(first: 100) { totalCount pageInfo { hasNextPage } nodes { url } }
  } }
}`;
function planning(config, issue) {
  const [owner, repo] = config.repo.split('/');
  const response = json(gh(['api', 'graphql', '--hostname', 'github.com', '-f', `query=${planningQuery}`,
    '-f', `owner=${owner}`, '-f', `repo=${repo}`, '-F', `number=${issue.number}`]));
  const node = response?.data?.repository?.issue;
  requireThat((response?.errors === undefined || (Array.isArray(response.errors) && !response.errors.length)) &&
    node?.url?.toLowerCase() === urlFor(config, issue.number).toLowerCase() &&
    node.state === 'OPEN' && node.updatedAt === issue.updatedAt, `Split source #${issue.number} changed during preflight`, EXIT.transient);
  const complete = (connection, read) => {
    requireThat(connection?.pageInfo?.hasNextPage === false && Array.isArray(connection.nodes) &&
      connection.nodes.length === connection.totalCount, `Incomplete split metadata for #${issue.number}`, EXIT.transient);
    return connection.nodes.map(read);
  };
  const link = item => {
    requireThat(issueUrl.test(item?.url), `Invalid dependency for #${issue.number}`, EXIT.transient);
    return item.url.toLowerCase();
  };
  const labels = complete(node.labels, label => label?.name);
  requireThat(labels.every(label => text(label) && label === label.trim() && !label.includes(',')), `Invalid label on #${issue.number}`, 1);
  const [priority, ...other] = complete(node.issueFieldValues, value => value).filter(value =>
    value?.field?.name?.toLowerCase() === 'priority').map(value => value.name);
  requireThat(priorities.includes(priority) && !other.length, `Split source #${issue.number} needs one native Priority`, 1);
  const blockedBy = complete(node.blockedBy, link);
  const blocking = complete(node.blocking, link);
  const declared = prerequisiteDeclarations(issue.body, config.repo);
  if (labels.some(label => label.toLowerCase() === 'blocked') ||
      declared.source || splitCutover(issue.body) ||
      [...declared.refs].some(ref => !blockedBy.includes(ref) && issueStatus(ref).state !== 'CLOSED')) return;
  const links = [...blockedBy, ...blocking];
  requireThat(new Set(links).size === links.length && !links.includes(node.url.toLowerCase()),
    `Invalid split graph for #${issue.number}`, EXIT.transient);
  const assignees = complete(node.assignees, user => user?.login);
  requireThat(assignees.every(text) && (node.issueType === null || text(node.issueType?.name)) &&
    (node.milestone === null || text(node.milestone?.title)), `Invalid split metadata for #${issue.number}`, EXIT.transient);
  return { labels, priority, blockedBy, blocking, assignees, type: node.issueType?.name, milestone: node.milestone?.title };
}

function splitPart(config, entry, part, metadata, token, check = false) {
  return checked(process.execPath, [issueCreateSplit, '--repo', config.repo, `--title=${part.title}`, '--body-file=-',
    `--split-source=${urlFor(config, entry.number)}`, `--split-claim=${token}`, `--priority=${metadata.priority}`,
    ...metadata.labels.map(label => `--label=${label}`), ...metadata.assignees.map(login => `--assignee=${login}`),
    ...['type', 'milestone'].flatMap(key => metadata[key] === undefined ? [] : [`--${key}=${metadata[key]}`]),
    ...metadata.blockedBy.map(ref => `--blocked-by=${ref}`), ...(check ? ['--check'] : [])], EXIT.transient,
  { input: part.body, stdio: ['pipe', 'pipe', 'inherit'], env: ghEnv }).trim().toLowerCase();
}

class SplitConflict extends Error {}
function splitInvariant(condition, message) {
  if (!condition) throw new SplitConflict(message);
}

function resumeSplit(config, record, save) {
  const { entry, metadata, token, content } = record.split;
  const url = urlFor(config, entry.number).toLowerCase();
  const readSource = () => {
    const issue = github(['issue', 'view', url, '--json', 'id,url,state,stateReason,title,body,updatedAt,labels']);
    requireThat(issue?.url?.toLowerCase() === url && text(issue.id) && ['OPEN', 'CLOSED'].includes(issue.state) &&
      text(issue.title) && (typeof issue.body === 'string' || issue.body === null) && text(issue.updatedAt) &&
      Array.isArray(issue.labels) && issue.labels.every(label => text(label?.name)), `Unreadable split source ${url}`, EXIT.transient);
    const body = issue.body ?? '';
    return { ...issue, body, marker: splitCutover(body) };
  };
  const patchSource = input => gh(['api', '--hostname', 'github.com', '--method', 'PATCH',
    `repos/${config.repo}/issues/${entry.number}`, '--input', '-'], JSON.stringify(input));
  const blocked = issue => issue.labels.some(label => label.name.toLowerCase() === 'blocked');
  const verifyLinks = issue => {
    const links = nativeLinks(issue.id);
    const same = (refs, live) => refs.length === live.size && refs.every(ref => live.has(ref));
    splitInvariant(same(metadata.blockedBy, links.blockedBy) && same(metadata.blocking, links.blocking), 'split source links changed');
  };
  const verifyPending = issue => {
    splitInvariant(issue.state === 'OPEN' && issue.marker?.state === 'pending' && issue.marker.token === token &&
      splitContent({ ...issue, body: issue.marker.body }) === content, 'split source or its claim changed');
    verifyLinks(issue);
  };
  let source = readSource();
  if (source.state === 'OPEN') {
    if (blocked(source)) return false;
    if (!source.marker) {
      splitInvariant(!record.parts.length && revision({ ...source, number: entry.number }) === record.revision,
        'split source changed before its claim');
      verifyLinks(source);
      // Publish admission state before the first part can exist. Dispatch and
      // explicit selection can both read it, even on a different host.
      patchSource({ body: splitCutoverLine('pending', token) + source.body });
      source = readSource();
      requireThat(source.marker?.token === token, `${url}: split claim not confirmed`, EXIT.transient);
    }
    if (blocked(source)) return false;
    verifyPending(source);
    for (let i = record.parts.length; i < entry.parts.length; i++) {
      const created = splitPart(config, entry, entry.parts[i], metadata, token);
      requireThat(issueUrl.test(created) && created.startsWith(`https://github.com/${config.repo.toLowerCase()}/issues/`) &&
        created !== url && !record.parts.includes(created), 'Unexpected split issue URL');
      record.parts.push(created);
      save();
    }
    for (const part of record.parts) {
      const issue = issueStatus(part);
      splitInvariant(issue.state === 'OPEN', `${part}: split part is no longer open`);
      const links = nativeLinks(issue.id).blockedBy;
      splitInvariant(metadata.blockedBy.every(ref => links.has(ref)), `${part}: split part links changed`);
    }
    for (const target of metadata.blocking) {
      const id = issueStatus(target).id;
      const links = nativeLinks(id).blockedBy;
      const missing = record.parts.filter(part => !links.has(part));
      if (missing.length) {
        try { gh(['issue', 'edit', target, '--add-blocked-by', missing.join(',')]); }
        catch { throw new Error(`${target}: missing or unverified split links to ${missing.join(', ')}`); }
      }
      const confirmed = nativeLinks(id).blockedBy;
      const unverified = record.parts.filter(part => !confirmed.has(part));
      requireThat(!unverified.length, `${target}: missing split links to ${unverified.join(', ')}`, EXIT.transient);
    }
    source = readSource();
    if (blocked(source)) return false;
    verifyPending(source);
    // Close and publish the completion proof in the same GitHub write. A
    // manual or delivery close of just the source cannot release these parts.
    patchSource({ body: splitCutoverLine('complete', token) + source.marker.body, state: 'closed', state_reason: 'not_planned' });
    source = readSource();
    requireThat(source.state === 'CLOSED', `${url}: split closure not confirmed`, EXIT.transient);
  }
  splitInvariant(source.stateReason === 'NOT_PLANNED' && source.marker?.state === 'complete' && source.marker.token === token &&
    record.parts.length === entry.parts.length, 'source closed without completing the split');
  for (const target of metadata.blocking) {
    const links = nativeLinks(issueStatus(target).id).blockedBy;
    if (links.has(url)) {
      splitInvariant(record.parts.every(part => links.has(part)), `${target}: split replacement links changed`);
      gh(['issue', 'edit', target, '--remove-blocked-by', url]);
    }
  }
  return true;
}

function applyOne(config, entry) {
  const url = urlFor(config, entry.number);
  if (entry.action === 'edit') {
    gh(['issue', 'edit', url, '--body-file=-'], entry.body);
  } else if (entry.action === 'close') {
    gh(['issue', 'close', url, '--reason', 'not planned', `--comment=${entry.comment}`]);
  }
}

function validatedPlan(work, repo, finalize = false) {
  const snapshot = readJson(join(work, 'snapshot.json'));
  requireThat(Array.isArray(snapshot?.issues) && (repo === undefined || snapshot.repo === repo),
    'Missing or mismatched snapshot', 1);
  let plan;
  const planPath = join(work, 'plan.json');
  if (!finalize && !snapshot.issues.length && !lstat(planPath)) return { snapshot, plan: [] };
  try { plan = parsePlan(snapshot, readFile(planPath), finalize); }
  catch (error) { requireThat(false, error.message, 1); }
  return { snapshot, plan };
}

function apply(config, work) {
  const { snapshot, plan } = validatedPlan(work, config.repo);
  if (!plan.length && (snapshot.rcaRequest || !lstat(stateDir(config)))) return;
  directory(stateDir(config), { create: true });
  directory(config.experimentState, { create: true });
  // Both reservation allocators take their state directory lock. Keep the
  // reservation recheck and all GitHub writes in the same critical section.
  locked(config.state, () => locked(config.experimentState, () => {
    let splitRetry = false;
    const reconcile = (number, record, save) => {
      try {
        if (!resumeSplit(config, record, save)) return;
        record.status = 'done';
      } catch (error) {
        console.error(`issue-hygiene: ${urlFor(config, number)}: ${error.message}`);
        if (!(error instanceof SplitConflict)) { splitRetry = true; return; }
        // Keep the evidence and leave any published cutover marker in place.
        // A conflicting source or part must not be released to delivery.
        record.status = 'conflict';
        record.conflict = error.message;
      }
      save();
    };
    if (!snapshot.rcaRequest) for (const [number, record] of pendingSplits(config)) {
      if (reserved(config, number)) continue;
      const prefix = `https://github.com/${config.repo.toLowerCase()}/issues/`;
      if (record.split.metadata.blocking.some(ref => ref.startsWith(prefix) && reserved(config, Number(ref.slice(prefix.length))))) continue;
      reconcile(number, record, () => writeJson(receiptPath(config, number), record));
    }
    const saved = new Map(snapshot.issues.map(issue => [issue.number, issue]));
    const current = new Map((plan.length ? census(config) : []).map(issue => [issue.number, issue]));
    const pending = plan.filter(entry => {
      const issue = current.get(entry.number);
      const previous = receipt(config, entry.number);
      const request = snapshot.rcaRequest && readJson(rcaRequestPath(config.state, entry.number));
      if (snapshot.rcaRequest) {
        if (request?.id !== snapshot.rcaRequest.id || request.result || previous?.status === 'applying' ||
          templateRolloutInput(urlFor(config, entry.number).toLowerCase())) return false;
        if (!issue || revision(issue) !== revision(saved.get(entry.number))) {
          writeJson(rcaRequestPath(config.state, entry.number), { ...request, result: 'keep', rejection: 'stale' });
          return false;
        }
        return !reserved(config, entry.number);
      }
      return issue && revision(issue) === revision(saved.get(entry.number)) && !reserved(config, entry.number) && !recorded(previous, issue);
    });
    const splitUrls = new Set(snapshot.rcaRequest ? [] : [
      ...pending.filter(entry => entry.action === 'split').map(entry => entry.number),
      ...[...pendingSplits(config)].map(([number]) => number),
    ].map(number => urlFor(config, number).toLowerCase()));
    const sourcePrefix = `https://github.com/${config.repo.toLowerCase()}/issues/`;
    const prepared = pending.flatMap(entry => {
      const metadata = entry.action === 'split' ? planning(config, current.get(entry.number)) : undefined;
      if (entry.action === 'split' && !metadata) return [];
      if (metadata?.blocking.some(target => target.startsWith(sourcePrefix) &&
        reserved(config, Number(target.slice(sourcePrefix.length))))) return [];
      // Do not create a replacement that depends on another source about to
      // be split. That dependent gets its own fresh plan after rewiring.
      if (metadata?.blockedBy.some(ref => splitUrls.has(ref))) return [];
      if (!metadata) return [{ entry }];
      const issue = current.get(entry.number);
      const token = randomUUID();
      if (issue.body.length + splitCutoverLine('complete', token).length > 65536) {
        console.error(`issue-hygiene: ${urlFor(config, entry.number)} has no room for split metadata`);
        return [];
      }
      // Nothing has been written yet. A split that fails its own preflight is
      // left for a fresh plan; it must not abort the other entries of the batch.
      try {
        for (const part of entry.parts) splitPart(config, entry, part, metadata, token, true);
      } catch (error) {
        console.error(`issue-hygiene: ${urlFor(config, entry.number)}: split skipped before any write: ${error.message}`);
        return [];
      }
      return [{ entry, split: { entry, metadata, token, content: splitContent(issue) } }];
    });
    for (const { entry, split } of prepared) {
      const changed = entry.action !== 'keep' && (!snapshot.rcaRequest || entry.body !== current.get(entry.number).body);
      const record = { status: changed ? 'applying' : 'kept', revision: revision(current.get(entry.number)),
        action: entry.action, parts: [], ...(split ? { split } : {}), ...(snapshot.rcaRequest && changed ? {
          rcaRequestId: snapshot.rcaRequest.id, bodyDigest: digest(entry.body), scopeVersion,
        } : {}) };
      const save = () => writeJson(receiptPath(config, entry.number), record);
      save();
      if (split) {
        reconcile(entry.number, record, save);
        continue;
      }
      if (changed) applyOne(config, entry);
      if (snapshot.rcaRequest && changed && census(config).find(issue => issue.number === entry.number)?.body !== entry.body) {
        // A competing write may be the body we just read. Never undo it or replay the edit.
        writeJson(rcaRequestPath(config.state, entry.number), { ...snapshot.rcaRequest, result: 'keep', rejection: 'readback' });
        record.status = 'rejected';
        save();
        requireThat(false, rejections.get('readback'), 1);
      }
      record.status = changed ? 'done' : 'kept';
      save();
      if (snapshot.rcaRequest) writeJson(rcaRequestPath(config.state, entry.number), {
        ...snapshot.rcaRequest, result: changed ? 'edit' : 'keep',
        ...(changed ? { bodyDigest: digest(entry.body), scopeVersion } : {}),
      });
    }
    requireThat(!splitRetry, 'Interrupted splits remain pending; see issue-hygiene diagnostics', EXIT.transient);
  }, true), true);
}

function registration(name) {
  const dags = process.env.DAGU_DAGS_DIR || join(process.env.DAGU_HOME || join(process.env.HOME ?? '', '.dagu'), 'dags');
  const files = ['yaml', 'yml'].map(ext => join(dags, `${name}.${ext}`)).filter(path => lstat(path));
  requireThat(files.length <= 1, `Ambiguous registration for ${name}`);
  return files.length ? realpathSync(files[0]) : undefined;
}

function enqueue(config, pendingOnly = false) {
  const pending = !pendingSplits(config).next().done;
  if (pendingOnly && !pending) return true;
  if (!remoteDagu()) {
    const dag = registration('issue-hygiene');
    if (!dag || !lstat(dag)?.isFile()) return false;
  }
  directory(stateDir(config), { create: true });
  locked(join(stateDir(config), 'enqueue.lock'), () => {
    const prefix = `hygiene-${digest(config.name).slice(0, 12)}-`;
    const active = json(dagu(['history', 'issue-hygiene', '--from', '1970-01-01', '--format', 'json', '--status', 'running,queued,waiting']));
    requireThat(Array.isArray(active) && active.every(row => text(row?.dagRunId)), 'Invalid issue hygiene history', EXIT.transient);
    if (active.some(row => row.dagRunId.startsWith(prefix)) || (!pending && !candidates(config, noTestsRule(config), true).length)) return;
    dagu(['enqueue', 'issue-hygiene', '--run-id', `${prefix}${randomUUID()}`, '--labels', `repo=${config.repo}`, '--params', `LANE=${config.name}`]);
  });
  return true;
}

/** @param {ReturnType<typeof loadLane>} config */
export function requestIssueHygiene(config) {
  let reason = 'DAG not registered';
  try {
    if (enqueue(config)) return;
  } catch {
    reason = 'scan or enqueue unavailable';
  }
  console.error(`workflow-kit: skipping issue-hygiene for ${config.repo}: ${reason}`);
}

function targetedRun(id) {
  const runs = json(dagu(['history', 'issue-hygiene', '--from', '1970-01-01', '--format', 'json', '--run-id', id]));
  requireThat(Array.isArray(runs) && runs.every(row => text(row?.dagRunId)), 'Invalid issue hygiene history', EXIT.transient);
  return runs.find(row => row.dagRunId === id);
}

const rcaRequestId = (c, diagnosed) => `hygiene-rca-${digest([c.dag, c.runId, c.url]).slice(0, 32)}${diagnosed ? '-l1' : ''}`;

export function confirmedRcaHygiene(c, bodyDigest, diagnosed) {
  if (templateRolloutInput(c.url) || !/^[a-f0-9]{64}$/.test(bodyDigest ?? '')) return false;
  const id = rcaRequestId(c, diagnosed);
  const request = readJson(rcaRequestPath(c.primaryState, c.issue));
  if (request?.id !== id) return false;
  if (request.result === 'edit') return request.scopeVersion === scopeVersion && request.bodyDigest === bodyDigest;
  if (request.result) return false;
  // A lost response can be recovered only with live readback that matches a
  // claim made by an executor that validated the scope before writing.
  const claimed = receipt(loadLane(c.config.laneFile), c.issue);
  return claimed?.scopeVersion === scopeVersion && claimed.rcaRequestId === id && claimed.bodyDigest === bodyDigest &&
    ['applying', 'done'].includes(claimed.status);
}

// Called under the primary state lock, also used by hygiene when applying an edit.
// The job remembers its claim even if the issue's request is later replaced.
export function requestRcaHygiene(c, reason, claim = () => {}, diagnosed = false) {
  requireThat(!templateRolloutInput(c.url), 'Criteria repair requires native prerequisite reconciliation', EXIT.reject);
  const path = rcaRequestPath(c.primaryState, c.issue);
  const id = rcaRequestId(c, diagnosed);
  const prior = readJson(path);
  const sameIncident = prior?.id === id;
  if (sameIncident) claim?.();
  if (sameIncident && prior.result) {
    requireThat(!rejections.has(prior.rejection), rejections.get(prior.rejection), EXIT.reject);
    return prior.result;
  }
  if (!sameIncident && !claim) requireThat(false, 'Targeted issue hygiene did not confirm an edit');
  if (prior && !prior.result) {
    const run = targetedRun(prior.id);
    if (/^(running|queued|waiting|not[ _-]started)$/i.test(run?.statusLabel ?? run?.status ?? '')) return;
    requireThat(!sameIncident, 'Targeted issue hygiene did not confirm an edit');
  }
  // Older jobs may lack the claim yet still have a retained run.
  if (prior) requireThat(!targetedRun(id), 'Targeted issue hygiene did not confirm an edit');
  const dag = remoteDagu() ? 'issue-hygiene' :
    registration('issue-hygiene') ?? fileURLToPath(new URL('../../factory/dags/issue-hygiene.yaml', import.meta.url));
  directory(dirname(path), { create: true });
  writeJson(path, { id, reason });
  claim();
  try {
    dagu(['enqueue', dag, '--run-id', id, '--params', `LANE=${c.config.name} ISSUE=${c.issue} RCA_REQUEST=${id}`]);
  } catch (error) {
    // Resolve an uncertain enqueue through the durable run identity on the sweep.
    console.error(`issue-hygiene enqueue: ${error.message}`);
  }
}

export function issueHygiene(args) {
  const { values, positionals: [step, ...extra] } = options(args, {
    lane: { type: 'string' }, work: { type: 'string' }, 'pending-only': { type: 'boolean' },
  }, true);
  requireThat(!extra.length && ['collect', 'validate-plan', 'finalize-plan', 'apply', 'enqueue'].includes(step) &&
    (!values['pending-only'] || step === 'enqueue'),
  'issue-hygiene collect|validate-plan|finalize-plan|apply|enqueue [--lane FILE] [--work DIR] [enqueue --pending-only]');
  if (step === 'validate-plan' || step === 'finalize-plan') {
    requireThat(text(values.work), 'Missing run artifact directory');
    const finalize = step === 'finalize-plan';
    const { plan } = validatedPlan(resolve(values.work), undefined, finalize);
    if (finalize) emit(plan);
    return;
  }
  const lane = process.env.HYGIENE_LANE;
  let file = values.lane;
  if (!file) {
    requireThat(text(lane) && identifier.test(lane), 'Expected a registered lane name');
    const dag = registration(lane);
    requireThat(dag && basename(dirname(dag)) === '.dagu', 'Expected a registered lane-owned DAG');
    file = join(dirname(dag), 'lane.env');
  }
  const config = loadLane(file);
  if (!values.lane) requireThat(config.name === lane && dirname(dirname(file)) === config.root, 'Registered lane identity mismatch');
  if (step === 'enqueue') {
    enqueue(config, values['pending-only']);
    return;
  }
  requireThat(text(values.work), 'Missing run artifact directory');
  const work = resolve(values.work);
  directory(work, { create: step === 'collect' });
  if (step === 'apply') return apply(config, work);
  const rule = noTestsRule(config);
  const id = process.env.HYGIENE_RCA_REQUEST;
  let issues, rcaRequest, repositoryRules;
  if (id) {
    const number = process.env.HYGIENE_ISSUE;
    requireThat(/^hygiene-rca-[a-f0-9]{32}(?:-l1)?$/.test(id) && /^[1-9]\d*$/.test(number), 'Invalid RCA hygiene identity');
    rcaRequest = readJson(rcaRequestPath(config.state, number));
    requireThat(rcaRequest?.id === id, 'Missing or mismatched RCA hygiene request');
    const issue = census(config).find(issue => String(issue.number) === number);
    issues = issue && !templateRolloutInput(urlFor(config, number).toLowerCase()) && !reserved(config, number) && !rcaRequest.result ?
      [{ ...issue, errors: issueShapeErrors(issue.body) }] : [];
    repositoryRules = Object.fromEntries(['AGENTS.md', 'docs/constraints.md'].flatMap(path => {
      const file = join(config.root, path);
      return lstat(file) ? [[path, readFile(file).slice(0, 12000)]] : [];
    }));
  } else issues = candidates(config, rule);
  writeJson(join(work, 'snapshot.json'), { repo: config.repo, noTestsRule: rule, issues, rcaRequest, repositoryRules });
  emit({ plan: issues.length ? 'yes' : 'no' });
}
