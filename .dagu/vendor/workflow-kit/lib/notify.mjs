import { accessSync, constants, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { atomicWrite, checked, directory, EXIT, KitError, locked, lstat, options, requireThat, run, text } from './runtime.mjs';
import { createHash } from 'node:crypto';
import { parseEnv } from 'node:util';
import { discoverLanes } from './lane-registry.mjs';
import { loadRouting, resolveRoute } from './routing.mjs';
import { admit, gateDir, recordDeferredIncident, validateAttemptRecord } from './rca-gate.mjs';
import { remoteDagu } from './dagu.mjs';
import { readJson, writeJson } from './lane.mjs';
import { collectNotices, decodeNotice, noticeId, relayedRecipient, relayNotice, runAttempt } from './notice-relay.mjs';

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

// Every thread this file starts is an operational escalation. The prefix gives
// it to Pones's second in command. Pones takes a thread back by removing it.
const prefix = '[SIC] ';
const sicTitle = title => prefix + title.replace(/^(?:\[SIC\] )+/, '');
const isSic = title => typeof title === 'string' && title.startsWith(prefix);
// One empty file for each thread that was seen with the prefix, by thread ID.
const sicRecord = id => join(process.env.XDG_STATE_HOME || join(homedir(), '.local/state'), 'a4s/sic-threads', id);

function rememberSic(id) {
  const path = sicRecord(id);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, '');
}

/** Whether Pones removed the prefix of this listed thread. Never read it, reuse it or send to it. */
function takenBack({ threadId: id, title }) {
  if (!isSic(title)) return Boolean(lstat(sicRecord(id)));
  rememberSic(id);
  return false;
}

/**
 * The threads that may hold a start whose reply was lost: first those with its
 * title, then renamed ones. Without the prefix, a thread is only a candidate if
 * the start had none either (an older kit).
 */
function startCandidates(threads, title) {
  const candidates = threads.filter(row => threadId.test(row?.threadId ?? '') && !takenBack(row) &&
    (isSic(row.title) || (!isSic(title) && row.title === title)));
  const sameTitle = row => sicTitle(row.title) === sicTitle(title);
  return [candidates.filter(sameTitle), candidates.filter(row => !sameTitle(row))].map(rows => rows.map(row => row.threadId));
}

// Suppress recurrences only when T3 confirms the exact notice is still open.
export function noticeThreadOpen(project, id) {
  if (!project || typeof id !== 'string' || !threadId.test(id)) return false;
  try {
    const rows = JSON.parse(checked(t3Binary(), ['thread', 'list', '--project', project, '--json'], EXIT.transient,
      { stdio: ['ignore', 'pipe', 'pipe'] }));
    const matches = Array.isArray(rows) ? rows.filter(row => row?.threadId === id) : [];
    return matches.length === 1 && matches[0].settled === false;
  } catch { return false; }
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

// The T3 host may register the same lane at a different path from the worker.
function recoveryProject(config) {
  // A worker-specific DAGU_HOME can be empty. The original registrations
  // remain in the operator's default Dagu home after the server moves.
  for (const dags of new Set([dirname(dirname(gateDir())), join(homedir(), '.dagu/dags')])) {
    const lane = discoverLanes(dags).find(lane => lane.env.GH_REPO?.toLowerCase() === config.repo.toLowerCase());
    if (lane) return lane.root;
  }
  return realpathSync(config.root);
}

// The status backlog is independent of RCA admission and of the model that
// diagnoses it. T3 acknowledges the message without waiting for an agent turn.
export function recoveryStatusNotice({ queue, config, identity }, status, body,
  { subject, title, legacyIdentity = identity, observeOnly = false, receiptLabel = 'RCA informational receipt', recipientReceipt = false }, relayed = false) {
  if (!relayed && remoteDagu()) {
    // The T3 host owns the receipts of this backlog.
    if (observeOnly) return false;
    // Older relay runs have no recipient output. Use a new relay key, but
    // retain the same authority-side message identity for deduplication.
    const run = relayNotice(noticeId(['recovery-status', config.repo, identity, status, ...(recipientReceipt ? ['recipient'] : [])]),
      { recovery: { identity, status, body,
      config: { repo: config.repo, root: config.root }, options: { subject, title, legacyIdentity, receiptLabel, recipientReceipt } } }, recipientReceipt);
    return recipientReceipt ? recipientFrom(relayedRecipient(run)) : true;
  }
  const project = relayed ? recoveryProject(config) : realpathSync(config.root);
  const digest = value => createHash('sha256').update(value).digest('hex');
  const projectKey = digest(JSON.stringify([config.repo.toLowerCase(), project]));
  const legacyPath = join(queue, `recovery-status-${projectKey}.json`);
  const legacyTitle = `RCA recovery status [${projectKey.slice(0, 16)}]`;
  const path = join(queue, `recovery-status-${digest(JSON.stringify(subject))}.json`);
  const messageId = digest(JSON.stringify([identity, status]));
  const marker = id => `${receiptLabel}: ${id}`;
  const t3 = t3Binary();
  const unconfirmed = receiptLabel === 'RCA informational receipt'
    ? 'RCA recovery status delivery could not be confirmed' : `${receiptLabel} could not be confirmed`;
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
        if (isSic(state.pendingTitle)) rememberSic(id);
      }
      state.deliveries[key] = id;
      clear(key);
      save();
    };
    const receipts = (key, candidates) => candidates.filter(id => typeof id === 'string' && threadId.test(id)).filter(id => {
      const shown = parse(run(t3, ['thread', 'show', '--json', '--messages', '100', id], readOptions));
      const readable = shown?.thread?.threadId === id && Array.isArray(shown.messages);
      if (recipientReceipt) requireThat(readable, unconfirmed, EXIT.transient);
      return readable && shown.messages.some(message =>
        message.role === 'user' && typeof message.text === 'string' && message.text.split('\n').includes(marker(key)));
    });
    const firstReceipts = (key, groups) => groups.reduce((found, group) => found.length ? found : receipts(key, group), []);
    const sentTo = (id, root) => list(root).filter(row => row?.threadId === id && !takenBack(row)).map(row => row.threadId);
    const observe = (key, ...groups) => {
      const matches = firstReceipts(key, groups);
      // Neither an attempted call nor a title alone is a delivery receipt.
      // An ambiguous write is observed, never repeated.
      requireThat(matches.length === 1, unconfirmed, EXIT.transient);
      confirm(matches[0], key);
    };
    const deliveredTo = () => {
      if (!recipientReceipt) return true;
      const id = state.deliveries[messageId];
      requireThat(threadId.test(id ?? ''), unconfirmed, EXIT.transient);
      const row = list(state.project).find(row => row?.threadId === id);
      return recipientFrom({ thread: id, link: row?.link });
    };
    if (state.deliveries[messageId]) return deliveredTo();
    if (state.pendingStart) {
      const pending = state.pendingStart;
      if (observeOnly && pending !== messageId) return false;
      const rows = list(state.pendingProject);
      const groups = startCandidates(rows, state.pendingTitle ?? title);
      if (!recipientReceipt || observeOnly || pending !== messageId) {
        observe(pending, ...groups);
        if (pending === messageId) return deliveredTo();
      } else {
        const matches = firstReceipts(pending, groups);
        if (matches.length === 1) {
          confirm(matches[0], pending);
          return deliveredTo();
        }
        // A crash after saving the claim but before starting T3 leaves no
        // thread. Only a complete read with no matching title or receipt
        // allows that claim to be tried again. Keep partial starts pending.
        requireThat(matches.length === 0 && rows.every(row => threadId.test(row?.threadId ?? '') &&
          text(row.title) && sicTitle(row.title) !== state.pendingTitle), unconfirmed, EXIT.transient);
      }
    }
    const pendingUpdate = state.pendingUpdates[messageId];
    if (pendingUpdate) {
      observe(messageId, sentTo(pendingUpdate === true ? state.thread : pendingUpdate, state.project));
      return deliveredTo();
    }
    // Project-scoped receipts predate subject-scoped threads. Acknowledge
    // this incident's old write without reusing its project-wide thread.
    const legacy = readJson(legacyPath);
    const legacyKey = digest(JSON.stringify([legacyIdentity, status]));
    const delivered = legacy?.deliveries?.[legacyKey];
    if (delivered) {
      confirm(delivered, messageId);
      return deliveredTo();
    }
    const update = legacy?.pendingUpdates?.[legacyKey];
    if (legacy?.pendingStart === legacyKey || update) {
      const matches = firstReceipts(legacyKey, update ? [sentTo(update === true ? legacy.thread : update, undefined)] :
        startCandidates(list(), legacyTitle));
      requireThat(matches.length === 1, unconfirmed, EXIT.transient);
      confirm(matches[0], messageId);
      return deliveredTo();
    }
    if (observeOnly) return false;
    let id = state.thread;
    if (id) {
      const threads = list(state.project).filter(thread => thread.threadId === id);
      const taken = threads.length === 1 && takenBack(threads[0]);
      // A scheduled digest can wait for the next census without interrupting
      // an input request. No send has been attempted for this message.
      if (!taken && subject === 'digest:stranded-exclusions' && threads.length === 1 &&
          threads[0].waitingForInput === true && !threads[0].archived && !threads[0].readOnly) return 'waiting';
      requireThat(taken || (threads.length === 1 && threads[0].waitingForInput === false && !threads[0].archived &&
        !threads[0].readOnly), 'T3 recovery backlog cannot receive an update', EXIT.transient);
      if (taken || threads[0].settled === true) {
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
      state.pendingTitle = sicTitle(title);
      state.pendingProject = project;
    }
    save();
    const reset = () => { clear(messageId); save(); };
    let response;
    try {
      const input = `${body}\n\n${marker(messageId)}\n`;
      response = run(t3, ['thread', id ? 'send' : 'start', '--json', ...(id ? [id] : ['--title', state.pendingTitle, project]), '-'],
        { input, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (error) {
      if (['ENOENT', 'EACCES', 'ENOEXEC'].includes(error.cause?.code)) reset();
      throw error;
    }
    const started = !id && response.status === 0 && startedThread(response.stdout.toString('utf8'));
    const sent = id && parse(response);
    if (started || (id && sent?.threadId === id && ['started', 'queued', 'steered', 'restarted'].includes(sent.delivery))) {
      confirm(started || id, messageId);
      return deliveredTo();
    }
    // These errors are reported before the CLI submits the message.
    // A connection error is ambiguous: the response can be lost after commit.
    if (/No running T3 Code server uses |No T3 Code project matches /.test(response.stderr?.toString() ?? '')) reset();
    requireThat(false, unconfirmed, EXIT.transient);
  });
}

function recipientFrom(receipt) {
  requireThat(threadId.test(receipt?.thread ?? ''), 'Missing T3 recipient receipt', EXIT.transient);
  // Only use a link from the confirmed thread's row, not from message text.
  requireThat(typeof receipt.link === 'string' && /^https?:\/\/[^\s()<>]+$/.test(receipt.link),
    'Missing T3 recipient link', EXIT.transient);
  return { thread: receipt.thread, link: receipt.link };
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
    role: legacy ? 'notify' : 'handoff', target: legacy ? 'orchestrator' : 'research',
    goal: 'Advise whether the published PASS warrants filing an implementation issue.',
    limits: 'Decision only. Do not file an issue or make changes. Report a recommendation to the operator; any execution needs separate authority and the applicable execution profile.',
  };
  return {
    role: rcaLabel ? 'rca' : 'notify', target: 'orchestrator', goal: 'Investigate the Dagu notice.',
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
    // The package slug names these exact bytes. Delivery receipts separately
    // keep the original dispatch line so a retry can reconcile the old start.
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

export async function notify(args) {
  if (args.length === 1 && args[0] === 'collect') {
    try { return collectNotices(); }
    finally {
      try { (await import('./scheduled-request.mjs')).collectScheduledRequests(); }
      finally { (await import('./delivery.mjs')).reconcileWorkerPostLand(); }
    }
  }
  if (args.length === 1 && args[0] === 'relayed') return sendRelayed();
  return sendNotice(args, () => readFileSync(0, 'utf8'));
}

// The send step of escalation (also used by queued legacy DAG snapshots).
function sendRelayed() {
  const { NOTICE_ID: id, NOTICE } = process.env;
  requireThat(/^notice-[0-9a-f]{48}$/.test(id ?? '') && text(NOTICE), 'notify relayed needs NOTICE_ID and NOTICE');
  const { args, message, lane, recovery, host } = decodeNotice(NOTICE);
  if (recovery) {
    const queue = dirname(gateDir());
    mkdirSync(queue, { recursive: true });
    const delivered = recoveryStatusNotice({ queue, config: recovery.config, identity: recovery.identity },
      recovery.status, recovery.body, recovery.options, true);
    if (recovery.options.recipientReceipt) console.log(JSON.stringify(recipientFrom(delivered)));
    else {
      requireThat(delivered === true, 'T3 recovery notice still pending', EXIT.transient);
      console.log('null');
    }
    return;
  }
  const dir = join(process.env.DAGU_HOME || join(homedir(), '.dagu'), 't3-notices');
  mkdirSync(dir, { recursive: true });
  const source = [];
  if (lane !== undefined) {
    // The run's copy of lane.env is on the worker. The name depends only on
    // the content, because the RCA gate compares it between tries.
    const file = join(dir, `lane-${createHash('sha256').update(lane).digest('hex').slice(0, 32)}.env`);
    atomicWrite(file, lane);
    source.push(`--lane=${file}`);
  }
  const file = join(dir, `${id}.json`);
  // Old and new run names have different queues. Share the receipt lock, not
  // the queue, so a replay cannot race the T3 write under the other name.
  locked(`${file}.lock`, () => sendNotice([...args, ...source, '--required'], () => message, { id, host, file }));
}

/** @param {{ id: string, host?: string, file: string } | undefined} [relayed] */
function sendNotice(args, input, relayed = undefined) {
  const { values } = options(args, { project: { type: 'string' }, title: { type: 'string' },
    'state-file': { type: 'string' }, 'untracked-start-file': { type: 'string' }, 'track-open-thread': { type: 'boolean' }, signature: { type: 'string' },
    'receipt-file': { type: 'string' },
    lane: { type: 'string' }, purpose: { type: 'string' }, required: { type: 'boolean' },
    'gate-dir': { type: 'string' }, cause: { type: 'string' }, 'run-id': { type: 'string' },
    dag: { type: 'string' }, issue: { type: 'string' }, repo: { type: 'string' }, 'operator-reason': { type: 'string' },
    'operator-evidence': { type: 'string' }, 'cause-repo': { type: 'string' }, 'attempt-record': { type: 'string' }, 'retry-incident': { type: 'string' },
    stop: { type: 'boolean' } });
  const { project, title, required, 'state-file': stateArg, 'untracked-start-file': untrackedArg,
    'track-open-thread': trackOpen } = values;
  const cap = process.env.T3_NOTIFY_MAX_SENDS || '5';
  requireThat(text(project) && !project.startsWith('-') && text(title) && (stateArg === undefined || text(stateArg)),
    'notify --project DIR --title TITLE [--state-file PATH [--untracked-start-file PATH]] [--required] < message');
  requireThat(counter.test(cap), 'T3_NOTIFY_MAX_SENDS must be a positive integer of up to nine digits');
  const state = stateArg === undefined ? undefined : resolve(stateArg);
  const untracked = untrackedArg === undefined ? undefined : resolve(untrackedArg);
  requireThat(!untracked || (text(untrackedArg) && state && untracked !== state && untracked !== `${state}.lock`),
    '--untracked-start-file requires a separate --state-file');
  let message = input();
  requireThat(text(message), 'notify needs a nonempty message on stdin');
  const [noticeLabel] = message.trimStart().split(/\s/, 1);
  const rcaNotice = noticeLabel === '[dag-rca]' || noticeLabel === '[dag-rca-agent]';
  const { purpose } = values;
  const decisionOnly = purpose === experimentDecision;
  requireThat(purpose === undefined || (decisionOnly && !rcaNotice) || (purpose === rcaRecovery && rcaNotice),
    'Invalid notice purpose or conflicting RCA label');
  const decision = classifyNotice(purpose, rcaNotice ? noticeLabel : undefined, process.env.T3_NOTIFY_LEGACY_CLASSIFIER === '1');
  const localReceipt = values['receipt-file'];
  requireThat(!localReceipt || (state && localReceipt !== state && !untracked && required && !rcaNotice && !relayed),
    'An L3 notice receipt needs its own file, a thread state file and --required');
  if (!relayed && remoteDagu()) return relay();
  const receiptFile = relayed?.file ?? localReceipt;
  /** @type {{ thread?: string, sent?: { input: string, project: string, title?: string, id?: string, at?: string, until?: string } }} */
  let receipt = {};
  const saveReceipt = () => { if (receiptFile) writeJson(receiptFile, receipt); };
  const decisionReceipt = `${experimentDecision}:`;
  const t3 = t3Binary();
  const send = (command, body) => run(t3, command, { input: body, stdio: ['pipe', 'pipe', 'inherit'] });
  let event;
  let rca;
  let rcaRouting;
  let startedOwner;

  function relay() {
    const fields = Object.fromEntries([...message.matchAll(/^[\t ]*(run_id|cause_key):[\t ]*(\S+)/gm)].map(match => match.slice(1)));
    const { lane, required: _required, 'gate-dir': _gate, 'receipt-file': _receipt, ...rest } = values;
    if (state) rest['state-file'] = state;
    if (untracked) rest['untracked-start-file'] = untracked;
    if (!rcaNotice) {
      rest['run-id'] ??= process.env.RUN_ID;
      rest.issue ??= process.env.ISSUE_NUM;
    }
    const runId = rest['run-id'] ?? fields.run_id ?? process.env.DAG_RUN_ID;
    const id = noticeId([runId ?? message, localReceipt ? localReceipt : runAttempt(), project, title, purpose, rest.cause ?? fields.cause_key]);
    relayNotice(id, {
      args: Object.entries(rest).filter(([, value]) => value !== undefined)
        .map(([key, value]) => value === true ? `--${key}` : `--${key}=${value}`),
      message, lane: lane && readFileSync(lane, 'utf8') }, Boolean(localReceipt));
  }

  const readT3 = command => JSON.parse(checked(t3, command, EXIT.transient, { stdio: ['ignore', 'pipe', 'inherit'] }));

  // The worker cannot see whether its last notice is still open, so it repeats
  // it. The threads of the same project and kind (its state file) decide here:
  // newest last, each with the failure signatures that were sent to it.
  const lastFile = relayed && trackOpen ? join(dirname(relayed.file),
    `last-${createHash('sha256').update(JSON.stringify([project, state ?? title])).digest('hex').slice(0, 32)}.json`) : undefined;
  /** @type {{ id: string, signatures: string[] }[]} */
  let known = [];
  function listThreads(root) {
    const threads = readT3(['thread', 'list', '--project', root, '--json']);
    requireThat(Array.isArray(threads), 'Cannot read the T3 threads', EXIT.transient);
    return threads;
  }
  function openThreads() {
    const threads = listThreads(project);
    return known.flatMap(entry => {
      const thread = threads.find(row => row?.threadId === entry.id && row.settled === false && !takenBack(row));
      return thread ? [{ ...entry, waiting: thread.waitingForInput === true }] : [];
    });
  }

  // T3 has no idempotency key. Look for the input saved before the write,
  // not a freshly rendered brief whose target spelling may have changed.
  function alreadySent() {
    const { sent } = receipt;
    if (!sent) return;
    const threads = listThreads(sent.project);
    const hasInput = id => readT3(['thread', 'show', '--json', '--messages', '100', id]).messages
      ?.some(({ role, text: body }) => role === 'user' && body?.includes(sent.input.trim()));
    if (sent.id) {
      const thread = threads.find(row => row?.threadId === sent.id);
      requireThat(!thread || !takenBack(thread), `Unconfirmed notice: Pones took back T3 thread ${sent.id}`, EXIT.transient);
      return thread && hasInput(sent.id) ? sent.id : undefined;
    }
    // The start ended before this first look, so a later thread is not its own.
    sent.until ??= new Date().toISOString();
    saveReceipt();
    const found = startCandidates(threads, sent.title).flat().find(hasInput);
    if (found) return found;
    // Pones may have removed the prefix already. Do not read those threads, and do not start a second one.
    const doubtful = threads.filter(row => !isSic(row?.title) && row?.createdBy !== 'user' && !row?.parentThreadId &&
      row?.createdAt >= sent.at && row.createdAt <= sent.until).map(row => row.threadId);
    requireThat(!doubtful.length, `Unconfirmed notice: it may be in a T3 thread without the ${prefix.trim()} prefix (${doubtful.join(', ')})`, EXIT.transient);
  }
  function aboutToSend(sent) {
    receipt.sent = sent;
    saveReceipt();
  }
  function deliver() {
    if (receiptFile) receipt = readJson(receiptFile) ?? {};
    if (receipt.thread) { console.log(receipt.thread); return; }
    if (rca) message = rca.packet.message;
    let notice = message;
    const addContext = line => {
      notice = `${notice}\n\n${line}\n`;
      message = `${message.trimEnd()}\n\n${line}\n`;
    };
    if (relayed) addContext(`${relayed.host ? `Worker host: ${relayed.host}. ` : ''}Notice receipt: ${relayed.id}`);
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
    // Read under the state file's lock: another notice may have changed it.
    if (lastFile) known = readJson(lastFile)?.threads ?? [];
    const seen = alreadySent();
    if (seen) return confirmed(seen);
    if (lastFile) {
      // The state file names a thread but not what was sent to it.
      if (threadId.test(id ?? '') && !known.some(entry => entry.id === id)) known = [{ id, signatures: [] }, ...known];
      const open = openThreads();
      known = open.map(({ id, signatures }) => ({ id, signatures }));
      // A message would answer the question that a waiting thread asks. Without
      // one, only a failure that this thread already has counts as delivered.
      const same = open.findLast(entry => values.signature && entry.signatures.includes(values.signature));
      const target = same ?? open.findLast(entry => !entry.waiting);
      if (target) {
        requireThat(target.waiting || sendAgain(target.id), 'T3 did not confirm the update of the open thread', EXIT.transient);
        return confirmed(target.id);
      }
    }
    const previousThread = threadId.test(id ?? '') && listThreads(project).find(row => row?.threadId === id);
    if (previousThread && !takenBack(previousThread)) {
      if (!lastFile && !decisionOnly && previousRoute === routeKey && counter.test(count ?? '') && Number(count) < Number(cap) &&
          (!trackOpen || previousThread.settled === false) && sendAgain(id)) {
        receipt.thread = id;
        saveReceipt();
        atomicWrite(state, `${id}\n${Number(count) + 1}\n${routeKey}\n`);
        console.log(id);
        return;
      }
      addContext(`Previous T3 thread: ${id}`);
    }
    const fallback = `${message.trimEnd()}\n\nTarget: ${decision.target}\nApproval: none\nGoal: ${decision.goal}\nPlan: ${readOnlyDiagnosis}\nLimits: ${decision.limits} ${writesOnly}\n`;
    const input = stageNotice({ project, title: rca?.packet.title ?? title, laneName: routing.env.LANE_NAME,
      repo: event?.repo ?? values.repo ?? routing.env.GH_REPO,
      dag: event?.dag ?? values.dag ?? routing.env.LANE_NAME,
      runId: event?.runId ?? values['run-id'] ?? process.env.RUN_ID,
      issue: event?.issue ?? values.issue ?? process.env.ISSUE_NUM,
      rcaLabel: rcaNotice ? noticeLabel : undefined, decision, notice, fallback });
    // Recurrence tracking needs the ID even for callers that never reuse a thread.
    const tracked = state || rca || trackOpen || relayed;
    const startTitle = sicTitle(rca?.packet.title ?? title);
    aboutToSend({ input, project: rca?.packet.project ?? project, title: startTitle, at: new Date().toISOString() });
    rca?.reserve();
    let result;
    try {
      result = run(t3, ['thread', 'start', ...(tracked ? ['--json'] : []), '--title', startTitle,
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
      if (unsupportedJson || result.status === EXIT.usage || /\b(?:ECONNREFUSED|connection refused)\b/i.test(diagnostics) ||
          (relayed && diagnostics.includes('No running T3 Code server uses '))) {
        rca?.reserve(false);
        aboutToSend(undefined);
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
      requireThat(!rca && !receiptFile, `${rca ? 'RCA' : 'T3'} start returned no confirmed thread ID`, EXIT.transient);
      if (untracked) atomicWrite(untracked, decisionOnly ? `${decisionReceipt} started\n` : 'started\n');
      return;
    }
    rememberSic(startedId);
    confirmed(startedId);

    function confirmed(id) {
      if (rca) startedOwner = { identity: rca.identity, project: rca.packet.project, id };
      else if (state) atomicWrite(state, `${id}\n1\n${routeKey}\n`);
      if (lastFile) {
        const signatures = known.find(entry => entry.id === id)?.signatures ?? [];
        if (values.signature && !signatures.includes(values.signature)) signatures.push(values.signature);
        writeJson(lastFile, { threads: [...known.filter(entry => entry.id !== id), { id, signatures }] });
      }
      receipt.thread = id;
      saveReceipt();
      console.log(id);
    }
    function sendAgain(id) {
      aboutToSend({ input: message, project, id });
      return send(['thread', 'send', id, '-'], message).status === 0 || (receiptFile && alreadySent());
    }
  }
  function deliverLocked() {
    if (rca || !state) return deliver();
    directory(dirname(state), { create: true });
    return locked(`${state}.lock`, deliver);
  }

  function updateRcaThread({ identity, owner, packet, reserve }) {
    if (alreadySent()) return;
    // Caller-supplied state files are legacy pointers, not RCA ownership.
    requireThat(owner?.identity === identity && owner.project === packet.project && threadId.test(owner.id ?? ''),
      'Cannot confirm the existing RCA thread owner', EXIT.transient);
    const result = run(t3, ['thread', 'list', '--project', packet.project, '--json']);
    let threads;
    try { threads = result.status === 0 && JSON.parse(result.stdout.toString('utf8')); } catch { /* Unknown. */ }
    const matches = Array.isArray(threads) ? threads.filter(row => row?.threadId === owner.id) : [];
    const [thread] = matches;
    requireThat(!thread || !takenBack(thread), `Pones took back RCA thread ${owner.id}`, EXIT.transient);
    requireThat(matches.length === 1 && ['idle', 'completed'].includes(thread.status) &&
      thread.settled === false && thread.snoozed === false && thread.archived !== true && !thread.readOnly &&
      thread.parentThreadId === null && thread.waitingForInput === false && thread.blockedOnThreadWait === false &&
      Array.isArray(thread.pendingBackgroundTasks) && thread.pendingBackgroundTasks.length === 0,
    'RCA thread is not confirmed open and idle in this project', EXIT.transient);
    const update = packet.message.split('\n').find(line => line.startsWith('Summary: ')) ?? packet.title;
    const input = `RCA recurrence: ${event.dag} run ${event.runId}${event.issue ? `, issue #${event.issue}` : ''}.\n${update}\nApproval: none.\nPlan: ${readOnlyDiagnosis}\nLimits: ${rcaLimits} ${writesOnly}\n`;
    aboutToSend({ input, project: packet.project, id: owner.id });
    reserve();
    requireThat(send(['thread', 'send', owner.id, '-'], input).status === 0,
      'Could not confirm RCA update to the existing thread', EXIT.transient);
    receipt.thread = owner.id;
    saveReceipt();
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
    if (receiptFile) receipt = readJson(receiptFile) ?? {};
    if (receipt.thread) { console.log(receipt.thread); return; }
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
      // This notice's own unclear try can be looked up before it is repeated.
      observable: Boolean(receipt.sent),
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
