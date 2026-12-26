import { accessSync, constants, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { atomicWrite, directory, EXIT, KitError, locked, lstat, options, requireThat, run, text } from './runtime.mjs';
import { createHash } from 'node:crypto';
import { parseEnv } from 'node:util';
import { loadRouting, resolveRoute } from './routing.mjs';
import { admit, gateDir, recordDeferredIncident, validateAttemptRecord } from './rca-gate.mjs';
import { readJson, writeJson } from './lane.mjs';

const counter = /^[1-9][0-9]{0,8}$/;
// The ID becomes a positional CLI argument on reuse, not an option.
const threadId = /^[A-Za-z0-9_][A-Za-z0-9_.:-]*$/;

function executableStat(path) {
  try {
    const stat = statSync(path);
    if (!stat.isFile()) return undefined;
    accessSync(path, constants.X_OK);
    return stat;
  } catch { return undefined; }
}

export function t3Binary({ T3_BIN, PATH, HOME } = process.env) {
  if (T3_BIN) return T3_BIN;
  for (const dir of PATH?.split(delimiter) ?? []) {
    const candidate = resolve(dir, 't3');
    if (executableStat(candidate)) return candidate;
  }
  if (!HOME) return 't3';

  const cache = resolve(HOME, '.npm/_npx');
  let entries;
  try { entries = readdirSync(cache).sort(); } catch { return 't3'; }
  let newest = 't3';
  let newestMtime = -Infinity;
  for (const entry of entries) {
    const candidate = join(cache, entry, 'node_modules/.bin/t3');
    const stat = executableStat(candidate);
    if (stat && stat.mtimeMs > newestMtime) {
      newest = candidate;
      newestMtime = stat.mtimeMs;
    }
  }
  return newest;
}

function startedThread(stdout) {
  // T3 prints a JSON object (possibly pretty-printed), then may print notices.
  if (!stdout.trimStart().startsWith('{')) return;
  for (const end of stdout.matchAll(/\}[\t ]*\r?$/gm)) {
    let payload;
    try { payload = JSON.parse(stdout.slice(0, end.index + 1)); } catch { continue; }
    const id = payload?.threadId;
    return typeof id === 'string' && threadId.test(id) ? id : undefined;
  }
}

// The status backlog is independent of RCA admission and of the model that
// diagnoses it. T3 acknowledges the message without waiting for an agent turn.
export function recoveryStatusNotice({ queue, config, identity }, status, body,
  { subject, title, legacyIdentity = identity, observeOnly = false }) {
  const project = realpathSync(config.root);
  const digest = value => createHash('sha256').update(value).digest('hex');
  const projectKey = digest(JSON.stringify([config.repo.toLowerCase(), project]));
  const legacyPath = join(queue, `recovery-status-${projectKey}.json`);
  const legacyTitle = `RCA recovery status [${projectKey.slice(0, 16)}]`;
  const path = join(queue, `recovery-status-${digest(JSON.stringify(subject))}.json`);
  const messageId = digest(JSON.stringify([identity, status]));
  const marker = id => `RCA informational receipt: ${id}`;
  const t3 = t3Binary();
  const unconfirmed = 'RCA recovery status delivery could not be confirmed';
  /** @type {Parameters<typeof run>[2]} */
  const readOptions = { stdio: ['ignore', 'pipe', 'pipe'] };
  const parse = result => {
    try { if (result.status === 0) return JSON.parse(result.stdout.toString('utf8')); } catch { /* Unknown. */ }
  };
  const list = (root = project) => {
    const threads = parse(run(t3, ['thread', 'list', '--project', root, '--json'], readOptions));
    requireThat(Array.isArray(threads), 'Cannot read the T3 recovery backlog', EXIT.transient);
    return threads;
  };
  return locked(`${path}.lock`, () => {
    const state = readJson(path) ?? {};
    state.deliveries ??= {};
    state.pendingUpdates ??= {};
    const save = () => writeJson(path, state);
    const clear = key => {
      if (state.pendingStart === key) {
        delete state.pendingStart;
        delete state.pendingTitle;
        delete state.pendingProject;
      }
      delete state.pendingUpdates[key];
    };
    const confirm = (id, key) => {
      if (state.pendingStart === key) {
        state.thread = id;
        state.project = state.pendingProject ?? project;
      }
      state.deliveries[key] = id;
      clear(key);
      save();
    };
    const receipts = (key, candidates) => candidates.filter(id => typeof id === 'string' && threadId.test(id)).filter(id => {
      const shown = parse(run(t3, ['thread', 'show', '--json', '--messages', '100', id], readOptions));
      return shown?.thread?.threadId === id && Array.isArray(shown.messages) && shown.messages.some(message =>
        message.role === 'user' && typeof message.text === 'string' && message.text.split('\n').includes(marker(key)));
    });
    const observe = (key, candidates) => {
      const matches = receipts(key, candidates);
      // Neither an attempted call nor a title alone is a delivery receipt.
      // An ambiguous write is observed, never repeated.
      requireThat(matches.length === 1, unconfirmed, EXIT.transient);
      confirm(matches[0], key);
    };
    if (state.deliveries[messageId]) return true;
    if (state.pendingStart) {
      const pending = state.pendingStart;
      if (observeOnly && pending !== messageId) return false;
      observe(pending, list(state.pendingProject).filter(thread => thread.title === (state.pendingTitle ?? title)).map(thread => thread.threadId));
      if (pending === messageId) return true;
    }
    const pendingUpdate = state.pendingUpdates[messageId];
    if (pendingUpdate) {
      observe(messageId, [pendingUpdate === true ? state.thread : pendingUpdate]);
      return true;
    }
    // Project-scoped receipts predate subject-scoped threads. Acknowledge
    // this incident's old write without reusing its project-wide thread.
    const legacy = readJson(legacyPath);
    const legacyKey = digest(JSON.stringify([legacyIdentity, status]));
    const delivered = legacy?.deliveries?.[legacyKey];
    if (delivered) {
      confirm(delivered, messageId);
      return true;
    }
    const update = legacy?.pendingUpdates?.[legacyKey];
    if (legacy?.pendingStart === legacyKey || update) {
      const candidates = update ? [update === true ? legacy.thread : update] :
        list().filter(thread => thread.title === legacyTitle).map(thread => thread.threadId);
      const matches = receipts(legacyKey, candidates);
      requireThat(matches.length === 1, unconfirmed, EXIT.transient);
      confirm(matches[0], messageId);
      return true;
    }
    if (observeOnly) return false;
    let id = state.thread;
    if (id) {
      const threads = list(state.project).filter(thread => thread.threadId === id);
      // A scheduled digest can wait for the next census without interrupting
      // an input request. No send has been attempted for this message.
      if (subject === 'digest:stranded-exclusions' && threads.length === 1 &&
          threads[0].waitingForInput === true && !threads[0].archived && !threads[0].readOnly) return 'waiting';
      requireThat(threads.length === 1 && threads[0].waitingForInput === false && !threads[0].archived &&
        !threads[0].readOnly, 'T3 recovery backlog cannot receive an update', EXIT.transient);
      if (threads[0].settled === true) {
        // This notice has not been submitted. Open a successor without losing
        // where to look for the receipts of any older, ambiguous sends.
        for (const key of Object.keys(state.pendingUpdates)) {
          if (state.pendingUpdates[key] === true) state.pendingUpdates[key] = id;
        }
        id = undefined;
      }
    }
    if (id) state.pendingUpdates[messageId] = id;
    else {
      state.pendingStart = messageId;
      state.pendingTitle = title;
      state.pendingProject = project;
    }
    save();
    const reset = () => { clear(messageId); save(); };
    let response;
    try {
      const input = `${body}\n\n${marker(messageId)}\n`;
      response = run(t3, ['thread', id ? 'send' : 'start', '--json', ...(id ? [id] : ['--title', title, project]), '-'],
        { input, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (error) {
      if (['ENOENT', 'EACCES', 'ENOEXEC'].includes(error.cause?.code)) reset();
      throw error;
    }
    const started = !id && response.status === 0 && startedThread(response.stdout.toString('utf8'));
    const sent = id && parse(response);
    if (started || (id && sent?.threadId === id && ['started', 'queued', 'steered', 'restarted'].includes(sent.delivery))) {
      confirm(started || id, messageId);
      return true;
    }
    // These errors are reported before the CLI submits the message.
    // A connection error is ambiguous: the response can be lost after commit.
    if (/No running T3 Code server uses |No T3 Code project matches /.test(response.stderr?.toString() ?? '')) reset();
    requireThat(false, unconfirmed, EXIT.transient);
  });
}

const experimentDecision = 'experiment-decision';
const rcaRecovery = 'rca-recovery';
// `Approval: none` withholds writes, not diagnosis.
const readOnlyDiagnosis = 'Start read-only diagnosis now and verify live state without operator confirmation: ' +
  'read files, logs, GitHub and Dagu runs, and inspect hosts with read-only commands, including over SSH.';
const writesOnly = 'These limits restrict writes, not read-only checks.';
const rcaLimits = 'This notice does not authorize changes. A retry, fix or enrollment requires the applicable execution profile and existing RCA authority.';
// On legacy lanes these are the Research instances. On unified lanes this
// filters the resolved destination, not the scope of the handoff. The purpose
// still determines the target and limits; an instance ID never grants authority.
const researchInstances = new Set(['claudeAgent', 'antigravity', 'codex']);

function classifyNotice(purpose, rcaLabel, legacy) {
  if (purpose === experimentDecision) return {
    role: legacy ? 'notify' : 'handoff', target: legacy ? 'ops' : 'research',
    goal: 'Advise whether the published PASS warrants filing an implementation issue.',
    limits: 'Decision only. Do not file an issue or make changes. Report a recommendation to the operator; any execution needs separate authority and the applicable execution profile.',
  };
  return {
    role: rcaLabel ? 'rca' : 'notify', target: 'ops', goal: 'Investigate the Dagu notice.',
    limits: rcaLabel
      ? rcaLimits
      : 'Investigate only; this notice does not authorize changes.',
  };
}

function stageNotice({ project, title, laneName, repo, dag, runId, issue, rcaLabel, decision, notice, fallback }) {
  let scratch;
  try {
    const script = join(homedir(), '.agents/skills/handoff/scripts/handoff.mjs');
    accessSync(script, constants.R_OK);
    const lane = (laneName || repo?.split('/').at(-1) || basename(project)).toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || 'dagu';
    // Keep the brief to structured identifiers; arbitrary notice text may
    // mention transient paths and belongs in the attachment, not the brief.
    const label = value => /^[\w.-]+(?:\/[\w.-]+)?$/.test(value ?? '') ? value : 'unknown';
    const brief = [
      `# ${rcaLabel ? `${rcaLabel} ` : ''}Dagu notice`, '',
      'From: Dagu via workflow-kit',
      `Target: ${decision.target}`,
      'Result needed by source: no',
      'Approval: none',
      `Goal: ${decision.goal}`,
      `State and evidence: Repo ${label(repo)}, DAG ${label(dag)}, run ${label(runId)}, issue #${label(issue)}.`,
      'Inputs: [Full notice](files/notice.txt).',
      `Plan: ${readOnlyDiagnosis} Read the full notice and verify its evidence.${rcaLabel ? ' Apply dag-rca.' : ''}`,
      `Limits: ${decision.limits} ${writesOnly}`,
      'Report: Summarize verified findings and any decision needed from the operator.', '',
    ].join('\n');
    const slug = `dagu-${createHash('sha256').update(JSON.stringify([project, title, brief, notice])).digest('hex')}`;
    scratch = mkdtempSync(join(realpathSync(tmpdir()), 'workflow-kit-notice-'));
    mkdirSync(join(scratch, 'files'));
    writeFileSync(join(scratch, 'HANDOFF.md'), brief);
    writeFileSync(join(scratch, 'files/notice.txt'), notice);
    const result = run(process.execPath, [script, 'stage', scratch, '--lane', lane, '--slug', slug],
      { stdio: ['ignore', 'pipe', 'pipe'] });
    const stdout = result.stdout.toString('utf8');
    if (result.status !== 0) {
      throw new Error(`stage exited ${result.status}: ${result.stderr.toString('utf8').trim() || stdout.trim() || 'no diagnostics'}`);
    }
    const line = stdout.replace(/\r?\n$/, '');
    requireThat(!/[\r\n]/.test(line) && /^Execute this handoff: \/.+\/HANDOFF\.md$/.test(line),
      'stage did not print a handoff line');
    return line;
  } catch (error) {
    console.error(`workflow-kit notify: could not stage handoff; using text notice (${error.message})`);
    return fallback;
  } finally {
    try { if (scratch) rmSync(scratch, { recursive: true, force: true }); }
    catch (error) { console.error(`workflow-kit notify: could not clean up handoff scratch (${error.message})`); }
  }
}

export function notify(args) {
  const { values } = options(args, { project: { type: 'string' }, title: { type: 'string' },
    'state-file': { type: 'string' }, 'untracked-start-file': { type: 'string' },
    lane: { type: 'string' }, purpose: { type: 'string' }, required: { type: 'boolean' },
    'gate-dir': { type: 'string' }, cause: { type: 'string' }, 'run-id': { type: 'string' },
    dag: { type: 'string' }, issue: { type: 'string' }, repo: { type: 'string' }, 'operator-reason': { type: 'string' },
    'operator-evidence': { type: 'string' }, 'cause-repo': { type: 'string' }, 'attempt-record': { type: 'string' }, 'retry-incident': { type: 'string' },
    stop: { type: 'boolean' } });
  const { project, title, required, 'state-file': stateArg, 'untracked-start-file': untrackedArg } = values;
  const cap = process.env.T3_NOTIFY_MAX_SENDS || '5';
  requireThat(text(project) && !project.startsWith('-') && text(title) && (stateArg === undefined || text(stateArg)),
    'notify --project DIR --title TITLE [--state-file PATH [--untracked-start-file PATH]] [--required] < message');
  requireThat(counter.test(cap), 'T3_NOTIFY_MAX_SENDS must be a positive integer of up to nine digits');
  const state = stateArg === undefined ? undefined : resolve(stateArg);
  const untracked = untrackedArg === undefined ? undefined : resolve(untrackedArg);
  requireThat(!untracked || (text(untrackedArg) && state && untracked !== state && untracked !== `${state}.lock`),
    '--untracked-start-file requires a separate --state-file');
  let message = readFileSync(0, 'utf8');
  requireThat(text(message), 'notify needs a nonempty message on stdin');
  const [noticeLabel] = message.trimStart().split(/\s/, 1);
  const rcaNotice = noticeLabel === '[dag-rca]' || noticeLabel === '[dag-rca-agent]';
  const { purpose } = values;
  const decisionOnly = purpose === experimentDecision;
  requireThat(purpose === undefined || (decisionOnly && !rcaNotice) || (purpose === rcaRecovery && rcaNotice),
    'Invalid notice purpose or conflicting RCA label');
  const decision = classifyNotice(purpose, rcaNotice ? noticeLabel : undefined, process.env.T3_NOTIFY_LEGACY_CLASSIFIER === '1');
  const decisionReceipt = `${experimentDecision}:`;
  const t3 = t3Binary();
  const send = (command, body) => run(t3, command, { input: body, stdio: ['pipe', 'pipe', 'inherit'] });
  let event;
  let rca;
  let rcaRouting;
  let startedOwner;
  function deliver() {
    if (rca) message = rca.packet.message;
    let notice = message;
    const addContext = line => {
      notice = `${notice}\n\n${line}\n`;
      message = `${message.trimEnd()}\n\n${line}\n`;
    };
    let previous = [];
    if (state && !rca) {
      if (untracked) {
        directory(dirname(untracked), { create: true });
        const receipt = lstat(untracked);
        requireThat(!receipt || receipt.isFile(), 'Expected a regular T3 untracked start file');
        if (receipt && (!decisionOnly || readFileSync(untracked, 'utf8') === `${decisionReceipt} started\n`)) return;
      }
      const stat = lstat(state);
      requireThat(!stat || stat.isFile(), 'Expected a regular T3 state file');
      if (stat) previous = readFileSync(state, 'utf8').split(/\r?\n/).filter(text);
    }
    const [id, count, previousRoute] = previous;
    // Decision receipts acknowledge this one notice; they never grant reuse of a thread.
    if (decisionOnly && threadId.test(id ?? '') && previousRoute?.startsWith(decisionReceipt)) return;
    let routing = rcaRouting ?? loadRouting(project, values.lane ? parseEnv(readFileSync(values.lane, 'utf8')) : undefined);
    const { role } = decision;
    const instanceIds = decision.target === 'research' ? researchInstances : undefined;
    if (instanceIds && !Object.hasOwn(routing.pools, role)) {
      routing = { ...routing, pools: { ...routing.pools, [role]: routing.pools.orchestrator ??
        [...routing.pools.deep ?? [], ...routing.pools.triage ?? []] } };
    }
    const route = resolveRoute(routing, role, { parent: routing.env.ROUTING_PARENT_PROVIDER, instanceIds });
    if (rcaNotice) addContext(`RCA routing parent for Phase 2: ${route.instanceId}`);
    const routeHash = createHash('sha256').update(JSON.stringify([route.instanceId, route.model, Object.entries(route.options).sort()])).digest('hex');
    const routeKey = decisionOnly ? `${decisionReceipt}${routeHash}` : routeHash;
    if (threadId.test(id ?? '')) {
      if (!decisionOnly && previousRoute === routeKey && counter.test(count ?? '') && Number(count) < Number(cap) &&
          send(['thread', 'send', id, '-'], message).status === 0) {
        atomicWrite(state, `${id}\n${Number(count) + 1}\n${routeKey}\n`);
        console.log(id);
        return;
      }
      addContext(`Previous T3 thread: ${id}`);
    }
    const fallback = decisionOnly || rcaNotice
      ? `${message.trimEnd()}\n\nTarget: ${decision.target}\nApproval: none\nGoal: ${decision.goal}\nPlan: ${readOnlyDiagnosis}\nLimits: ${decision.limits} ${writesOnly}\n`
      : message;
    const input = stageNotice({ project, title: rca?.packet.title ?? title, laneName: routing.env.LANE_NAME,
      repo: event?.repo ?? values.repo ?? routing.env.GH_REPO,
      dag: event?.dag ?? values.dag ?? routing.env.LANE_NAME,
      runId: event?.runId ?? values['run-id'] ?? process.env.RUN_ID,
      issue: event?.issue ?? values.issue ?? process.env.ISSUE_NUM,
      rcaLabel: rcaNotice ? noticeLabel : undefined, decision, notice, fallback });
    const tracked = state || rca;
    rca?.reserve();
    let result;
    try {
      result = run(t3, ['thread', 'start', ...(tracked ? ['--json'] : []), '--title', rca?.packet.title ?? title,
        '--provider', route.instanceId, '--model', route.model,
        ...Object.entries(route.options).flatMap(([key, value]) => ['--option', `${key}=${value}`]), rca?.packet.project ?? project, '-'],
        { input, stdio: ['pipe', 'pipe', tracked ? 'pipe' : 'inherit'] });
    } catch (error) {
      if (['ENOENT', 'EACCES', 'ENOEXEC'].includes(error.cause?.code)) rca?.reserve(false);
      throw error;
    }
    if (result.stderr) process.stderr.write(result.stderr);
    if (tracked && result.status !== 0) {
      const diagnostics = `${result.stderr}\n${result.stdout}`;
      const unsupportedJson = /(?:unrecognized|unknown|unsupported|unexpected|invalid) (?:flag|option|argument)[^\r\n]*--json\b/i.test(diagnostics);
      // A failed launch or refused connection did not reach T3. A generic
      // nonzero status could instead mean the start response was lost.
      if (unsupportedJson || result.status === EXIT.usage || /\b(?:ECONNREFUSED|connection refused)\b/i.test(diagnostics)) {
        rca?.reserve(false);
      }
      requireThat(!unsupportedJson, 'T3 thread start requires a CLI supporting --json');
      requireThat(result.status !== EXIT.usage, 'Invalid T3 thread start arguments');
    }
    requireThat(result.status === 0, `T3 ${role} route unavailable (${route.instanceId})${rca ? '' : '; pause and escalate to Pones'}`, EXIT.transient);
    if (!tracked) {
      process.stdout.write(result.stdout);
      return;
    }
    const stdout = result.stdout.toString('utf8');
    const startedId = startedThread(stdout);
    if (!startedId) {
      // The start succeeded remotely. Do not replace the issue's last known
      // thread or let this incident's fallback perform another start.
      const limit = 1024;
      console.error(`workflow-kit notify: T3 started a thread but returned no usable thread ID; stdout: ${JSON.stringify(stdout.slice(0, limit))}${stdout.length > limit ? ' (truncated)' : ''}`);
      requireThat(!rca, 'RCA start returned no confirmed thread ID', EXIT.transient);
      if (untracked) atomicWrite(untracked, decisionOnly ? `${decisionReceipt} started\n` : 'started\n');
      return;
    }
    if (rca) {
      console.log(startedId);
      startedOwner = { identity: rca.identity, project: rca.packet.project, id: startedId };
      return;
    }
    atomicWrite(state, `${startedId}\n1\n${routeKey}\n`);
    console.log(startedId);
  }
  function deliverLocked() {
    if (rca || !state) return deliver();
    directory(dirname(state), { create: true });
    return locked(`${state}.lock`, deliver);
  }

  function updateRcaThread({ identity, owner, packet, reserve }) {
    // Caller-supplied state files are legacy pointers, not RCA ownership.
    requireThat(owner?.identity === identity && owner.project === packet.project && threadId.test(owner.id ?? ''),
      'Cannot confirm the existing RCA thread owner', EXIT.transient);
    const result = run(t3, ['thread', 'list', '--project', packet.project, '--json']);
    let threads;
    try { threads = result.status === 0 && JSON.parse(result.stdout.toString('utf8')); } catch { /* Unknown. */ }
    const matches = Array.isArray(threads) ? threads.filter(row => row?.threadId === owner.id) : [];
    const [thread] = matches;
    requireThat(matches.length === 1 && ['idle', 'completed'].includes(thread.status) &&
      thread.settled === false && thread.snoozed === false && thread.archived !== true && !thread.readOnly &&
      thread.parentThreadId === null && thread.waitingForInput === false && thread.blockedOnThreadWait === false &&
      Array.isArray(thread.pendingBackgroundTasks) && thread.pendingBackgroundTasks.length === 0,
    'RCA thread is not confirmed open and idle in this project', EXIT.transient);
    const update = packet.message.split('\n').find(line => line.startsWith('Summary: ')) ?? packet.title;
    reserve();
    requireThat(send(['thread', 'send', owner.id, '-'],
      `RCA recurrence: ${event.dag} run ${event.runId}${event.issue ? `, issue #${event.issue}` : ''}.\n${update}\nApproval: none.\nPlan: ${readOnlyDiagnosis}\nLimits: ${rcaLimits} ${writesOnly}\n`).status === 0,
    'Could not confirm RCA update to the existing thread', EXIT.transient);
  }

  try {
    if (!rcaNotice) return deliverLocked();
    const fields = new Map();
    for (const [, key, value] of message.matchAll(/^[\t ]*(repo|dag|run_id|issue|cause_key|operator_reason|operator_evidence):[\t ]*([^\r\n]*)/gm)) {
      if (!fields.has(key)) fields.set(key, value.trim());
    }
    const issue = values.issue ?? fields.get('issue');
    const dir = values['gate-dir'] || process.env.RCA_GATE_DIR || gateDir();
    event = {
      repo: (values.repo ?? fields.get('repo'))?.toLowerCase(), causeRepo: values['cause-repo']?.toLowerCase(),
      dag: values.dag ?? fields.get('dag'),
      runId: values['run-id'] ?? fields.get('run_id'),
      issue: /^[1-9][0-9]*$/.test(issue ?? '') ? Number(issue) : undefined,
      cause: values.cause ?? fields.get('cause_key'),
      operatorReason: values['operator-reason'] ?? fields.get('operator_reason'),
      operatorEvidence: values['operator-evidence'] ?? fields.get('operator_evidence'),
      retry: values['retry-incident'] && JSON.parse(values['retry-incident']), stop: values.stop,
    };
    let attempt;
    try { attempt = JSON.parse(values['attempt-record'] ?? 'null'); } catch { /* Rejected below. */ }
    const checked = validateAttemptRecord(attempt).valid;
    const complete = text(event.dag) && (!text(issue) || Number.isSafeInteger(event.issue));
    const laneFile = values.lane && resolve(values.lane);
    // Keep the audited dispatch shape used by the pinned Dagu gate.
    const decision = checked && complete ? admit(dir, event, { deliver(action, existingState) {
      if (action === 'notify') {
        deliverLocked();
        return startedOwner;
      }
      updateRcaThread(existingState);
    },
      packet: { project: realpathSync(project), title, message, attempt, lane: laneFile },
      prepare(receipt) {
        const { packet } = receipt;
        requireThat(packet.project === realpathSync(project) && packet.lane === laneFile,
          'RCA notice project or lane changed since admission', EXIT.transient);
        rcaRouting = loadRouting(packet.project, packet.lane ? parseEnv(readFileSync(packet.lane, 'utf8')) : undefined);
        const lane = rcaRouting.env;
        requireThat(lane.GH_REPO?.toLowerCase() === event.repo &&
          text(lane.REPO_ROOT) && realpathSync(lane.REPO_ROOT) === packet.project,
        'RCA incident does not belong to this project', EXIT.transient);
        rca = receipt;
      },
    }) : recordDeferredIncident(dir, event, checked ? 'incomplete incident identity' : 'missing or invalid checked attempt');
    if (event.stop || decision.reason === 'notice delivery uncertain') {
      requireThat(decision.action !== 'queue', `RCA notice pending: ${decision.reason}`, EXIT.transient);
    }
    if (decision.action !== 'notify') {
      console.error(`workflow-kit notify: suppressed ${noticeLabel} (${decision.action}: ${decision.reason ?? 'below limit'})`);
    }
  } catch (error) {
    if (required || (error instanceof KitError && error.status === EXIT.usage)) throw error;
    console.error(`workflow-kit notify (best effort): ${error.message}`);
  }
}
