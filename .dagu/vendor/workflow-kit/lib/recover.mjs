// Escalation ladder on top of the ordinary Delivery ledger. No second
// implementation, gate or QA engine: L1 and L2 only add a diagnosis and budget.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { parseEnv } from 'node:util';
import { probeStage, repeatedBuildkiteStage } from './attempt.mjs';
import { blockPrivacyEvent, implementationBlockRejection } from './block-rejection.mjs';
import { recordCooldown } from './cooldown.mjs';
import { git, gitEnv, gitRun } from './delivery.mjs';
import { clearStall, command, emit, json, notify, parseRoute, read, role, write } from './escalation.mjs';
import { EXIT, requireThat } from './runtime.mjs';
import { deliveryRunDir, json as parseJson } from './lane.mjs';

/** @param {string[]} args Dagu passes everything but the step in the environment. */
export function recover([step, option]) {
  const { DAGU_DIR, RUN_ID, LEVEL, SESSIONS, WORKTREE, MAX_ATTEMPTS, ANSWER, ENGINE, DELIVERY_DAG } = process.env;
  const experiment = ENGINE === 'experiment';
  const run = dirname(DAGU_DIR);
  const state = dirname(dirname(run));
  // Four waits of 15 minutes for something that is not an issue.
  const maxWaits = 4;
  const ledgerFile = join(run, 'attempt-ledger.json');
  const issue = json(join(run, 'issue.json'));
  const reservation = json(join(run, 'reservation.json'));
  const replay = !reservation && step === 'l3' && json(join(run, 'cleaned.json')) === true;
  const number = reservation?.issue ?? (replay && issue?.number);
  requireThat(/^[1-9]\d*$/.test(String(number)) && typeof issue?.body === 'string', 'Missing recovery issue snapshot');
  requireThat(issue.number === undefined || String(issue.number) === String(number), 'Invalid recovery issue snapshot');
  const digest = createHash('sha256').update(issue.body).digest('hex');
  const incidentFile = join(state, 'incidents', `${number}.json`);
  const receiptFile = join(state, 'incidents', `${number}.l3.json`);
  const saved = json(incidentFile);
  const incident = saved?.digest === digest ? saved : { digest, count: 0, history: [] };
  const ledger = json(ledgerFile);
  const correction = json(join(run, 'experiment-continuation.json'))?.repair;
  // CI already performed L1's intervention on the unchanged candidate.
  // No model RETRY may turn the same infrastructure failure into a new edit.
  const pastL1 = LEVEL === 'l1' && ledger?.result?.stage === repeatedBuildkiteStage;
  const spent = ledger?.count >= Number(MAX_ATTEMPTS);
  const diagnosisOnly = LEVEL === 'l2' && spent && !experiment && !correction;
  const save = () => write(incidentFile, incident);
  const laneFile = join(DAGU_DIR, 'lane.env');
  const lane = parseEnv(read(laneFile));
  if (replay) requireThat(issue.url?.toLowerCase() === `https://github.com/${lane.GH_REPO.toLowerCase()}/issues/${number}`,
    'Invalid recovery issue snapshot');

  const identity = DELIVERY_DAG ? `Lane: ${lane.LANE_NAME} · DAG: ${DELIVERY_DAG} · Run: ${RUN_ID}\n\n` : '';
  const brief = (last, rejection = '') => `${last.level.toUpperCase()} diagnosis\n${last.brief}\n\nLatest rejection\n${rejection}`;
  const historyBrief = h => h.proofFailure ? `${h.brief}\n\nProof failed: ${h.proofFailure}` : h.brief;
  const rcaFor = runId => {
    const entry = incident.history.findLast(h => h.run === runId && h.level === 'l2');
    if (runId && entry && ['HUMAN', 'FIX', 'RETRY', 'UNPROVEN', 'STALE', 'STALLED'].includes(entry.route) &&
        typeof entry.reason === 'string' && entry.reason.trim() && typeof entry.brief === 'string' && entry.brief.trim()) {
      return { runId, level: entry.level, route: entry.route, reason: entry.reason };
    }
  };
  // A pending notice is resumable only with the diagnosis it was written for.
  const pendingRca = () => {
    // Legacy delivery DAGs omit DELIVERY_DAG and use the lane name.
    if (!experiment && (incident.l3?.dag || lane.LANE_NAME) !== (DELIVERY_DAG || lane.LANE_NAME)) return;
    const recorded = incident.l3?.rca;
    const current = recorded && rcaFor(incident.l3.runId);
    if (current && recorded.runId === current.runId && recorded.level === current.level &&
        recorded.route === current.route && recorded.reason === current.reason) return recorded;
  };
  const hasRcaReceipt = receipt => receipt?.digest === digest && receipt.rca?.runId && receipt.rca.runId === receipt.noticeRun;

  switch (step) {
    case 'experiment-start': {
      const result = json(join(run, 'experiment.json'));
      requireThat(experiment && result?.phase === 'rejected', 'No rejected experiment to investigate');
      recordCooldown(state, String(number), RUN_ID);
      // Finish a pending L3 before paying for another diagnosis.
      const receipt = json(receiptFile);
      emit({ next: pendingRca() || (hasRcaReceipt(receipt) && receipt.runId === RUN_ID) ? 'l3' : 'l1' });
      break;
    }
    case 'experiment-stage': {
      const result = json(join(run, 'experiment.json'));
      requireThat(experiment && result?.phase === 'rejected' && ['l1', 'l2'].includes(LEVEL), 'No experiment recovery level to stage');
      const dir = join(SESSIONS, LEVEL);
      write(join(dir, 'role.md'), role(`experiment-${LEVEL}`));
      const draft = result.digest ? `\nPrivate staged draft: ${join(run, 'report.md')}\n` : '';
      write(join(dir, 'case.md'), `# ${lane.GH_REPO}#${number}\n\n${issue.title}\n\n${issue.body}\n\n` +
        `## Rejected experiment\n\n${result.step}: ${result.reason}\n${draft}\n` +
        `## Earlier interventions\n\n${incident.history.map(h => `### ${h.level}: ${h.route}\n${historyBrief(h)}`).join('\n\n') || 'None.'}\n`);
      break;
    }
    case 'experiment-route': {
      requireThat(experiment && ['l1', 'l2'].includes(LEVEL), 'Missing experiment recovery level');
      let entry = incident.history.find(h => h.run === RUN_ID && h.level === LEVEL);
      if (!entry) {
        const answer = existsSync(ANSWER) ? read(ANSWER).trim() : '';
        const { route, reason } = parseRoute(answer, ['WAIT', 'HUMAN']);
        const on = route === 'WAIT' && blocker(reason, lane, number);
        entry = { run: RUN_ID, level: LEVEL, route: route === 'WAIT' && !on ? 'STALE' : route,
          reason, on: on || undefined, brief: answer };
        incident.history.push(entry);
        save();
      }
      emit({ next: entry.route === 'WAIT' ? 'wait' : LEVEL === 'l1' ? 'l2' : 'l3' });
      break;
    }
    // A new run of the same unchanged issue continues its budget.
    case 'resume':
      if (correction) break;
      if (json(receiptFile)?.runId !== RUN_ID) rmSync(receiptFile, { force: true });
      if (incident.diagnostics && !ledger) {
        write(ledgerFile, { count: incident.count, revalidate: false, summary: incident.summary, diagnostics: incident.diagnostics, probe: incident.probe });
      }
      break;
    // After every attempt: keep the count across runs and the diagnosis across
    // attempts of the same level.
    case 'record': {
      Object.assign(incident, { count: ledger.count, summary: ledger.summary, diagnostics: ledger.diagnostics });
      save();
      const last = incident.history.at(-1);
      if (last?.route === 'RETRY' && ledger.result?.outcome === 'retry') {
        write(ledgerFile, { ...ledger, diagnostics: brief(last, ledger.diagnostics) });
      }
      break;
    }
    case 'stage': {
      // L3 still needs an L2 diagnosis even when Delivery cannot try a fix.
      const investigate = !pastL1 && (!spent || (diagnosisOnly && !pendingRca()));
      emit({ investigate });
      if (!investigate) break;
      const dir = join(SESSIONS, LEVEL);
      write(join(dir, 'role.md'), diagnosisOnly
        ? '# L2: diagnose an exhausted delivery\n\nRead case.md and explain the cause and the next action. Do not commit, stage a patch, or touch live services. ' +
          'No implementation attempts remain. End with `ROUTE: HUMAN <decision>` or `ROUTE: WAIT <owner/repo#number> <why>`.\n'
        : role(LEVEL));
      let proofInputs = '';
      if (LEVEL === 'l2' && !diagnosisOnly && ledger.result.stage !== probeStage) {
        const ref = `origin/${lane.BASE || 'main'}`;
        const base = git(WORKTREE, ['rev-parse', '--verify', `refs/remotes/${ref}^{commit}`]).trim();
        write(join(dir, 'proof-base.json'), { base });
        proofInputs = `## Proof checkout\n\nIssue worktree: \`${WORKTREE}\` (including dirty and untracked files).\n` +
          `Whole candidate: the files from \`${ref}\` at pinned commit \`${base}\`.\n\n`;
      }
      write(join(dir, 'case.md'), `# ${lane.GH_REPO}#${number}\n\n${identity}${issue.title}\n\n${issue.body}\n\n` +
        `## Last result\n\n${ledger.result.outcome} at ${ledger.result.stage} after ${ledger.count} attempts\n\n${ledger.diagnostics ?? ledger.summary}\n\n` +
        proofInputs +
        `## Earlier interventions\n\n${incident.history.map(h => `### ${h.level}: ${h.route}\n${historyBrief(h)}`).join('\n\n') || 'None.'}\n`);
      break;
    }
    case 'route': {
      if (pastL1) { emit({ retry: false }); break; }
      const answer = read(ANSWER).trim();
      const { route: requested, reason } = parseRoute(answer, ['RETRY', 'WAIT', 'HUMAN']);
      // A repair at the cap is a recommendation for the human, not a retry.
      let route = diagnosisOnly && requested === 'RETRY' ? 'HUMAN' : requested;
      let on;
      // A probe proves itself: its controls run before it judges the candidate.
      const probe = ledger.result.stage === probeStage;
      let l2Proposal, proofFailure;
      if (LEVEL === 'l2' && route === 'RETRY' && !probe) {
        const dir = join(SESSIONS, 'l2');
        const base = reason.startsWith('whole candidate: ') ? json(join(dir, 'proof-base.json')).base : undefined;
        proofFailure = proven(dir, WORKTREE, base);
        if (proofFailure) route = 'UNPROVEN';
        else l2Proposal = { base };
      }
      if (route === 'WAIT') {
        on = blocker(reason, lane, number);
        if (on === false) route = 'STALE';
        else if (!on && (incident.waits = (incident.waits ?? 0) + 1) >= maxWaits) route = 'STALLED';
      }
      if (on || !['WAIT', 'STALLED'].includes(route)) incident.waits = 0;
      incident.history.push({ run: RUN_ID, level: LEVEL, route, reason, proofFailure, on, brief: answer });
      incident.count = ledger.count;
      const retry = route === 'RETRY';
      const diagnostics = brief(incident.history.at(-1), ledger.diagnostics);
      if (retry && probe) incident.probe = diagnostics;
      save();
      if (retry) {
        // Same ledger, same counters: Delivery sees one more rejection to fix.
        write(ledgerFile, { ...ledger, l2Proposal, revalidate: probe, probe: incident.probe, result: { ...ledger.result, outcome: 'retry' }, diagnostics });
      }
      emit({ retry });
      break;
    }
    case 'finish':
    case 'settle': {
      const last = incident.history.findLast(h => h.run === RUN_ID);
      const { outcome, commit = '' } = ledger.result;
      if (correction) {
        emit({ next: outcome === 'pass' ? 'corrected' : 'correction-unlanded', commit, already_delivered: false });
        break;
      }
      Object.assign(incident, { count: ledger.count, summary: ledger.summary, diagnostics: ledger.diagnostics });
      save();
      let next;
      if (outcome === 'pass') {
        next = 'pass';
        // Reopening the issue starts a new budget.
        rmSync(incidentFile, { force: true });
      }
      else if (pastL1) next = 'l2';
      else if (last?.route === 'WAIT') next = 'wait';
      else next = LEVEL === 'l1' ? 'l2' : 'l3';
      emit({ next, commit, ...(step === 'settle' && { already_delivered: Boolean(ledger.result.verified_at) }) });
      break;
    }
    // GitHub holds the wait: the selector passes over the issue until it closes.
    case 'wait': {
      const { on } = incident.history.at(-1);
      if (on) command('gh', ['issue', 'edit', number, '--repo', lane.GH_REPO, '--add-blocked-by', on]);
      recordCooldown(state, String(number), RUN_ID);
      break;
    }
    case 'l3': {
      const writtenBlock = option === '--written-block';
      const settleHold = () => {
        // The failure reporter has no delivery clear_stall step.
        if (writtenBlock) clearStall(state, String(number), RUN_ID);
        if (incident.l3 || incident.noticed) {
          write(incidentFile, { digest, count: 0, history: [],
            ...(incident.l3?.event === blockPrivacyEvent ? {} : { diagnostics: incident.history.map(historyBrief).join('\n\n') }) });
        }
      };
      const receipt = json(receiptFile);
      if (hasRcaReceipt(receipt) && (receipt.runId === RUN_ID || (pendingRca() && receipt.noticeRun === incident.l3.runId))) {
        settleHold();
        break;
      }
      const rejection = writtenBlock && !experiment && !replay && implementationBlockRejection(run, RUN_ID, number);
      const privacy = Boolean(rejection || (incident.l3?.event === blockPrivacyEvent && incident.l3.runId === RUN_ID));
      if (rejection && (incident.l3?.event !== blockPrivacyEvent || incident.l3.runId !== RUN_ID)) {
        incident.l3 = rejection;
        delete incident.noticed;
        save();
      }
      let writtenReason = !experiment && ledger?.result?.stage === 'harness_blocked' ? ledger.summary : undefined;
      const missingRca = 'Missing RCA record for L3: expected a recorded L2 diagnosis';
      if (writtenBlock && !privacy && !pendingRca()) {
        const triage = json(join(run, 'written-block-triage.json'));
        requireThat(!replay && !experiment && String(number) === triage?.issue && triage.next === 'recover', missingRca, EXIT.malformed);
        incident.history.push(...triage.briefs.map(entry => ({ ...entry, run: RUN_ID })));
        incident.count = ledger?.count ?? incident.count;
        writtenReason = triage.summary;
      }
      const pending = pendingRca();
      const rca = pending ?? rcaFor(RUN_ID);
      requireThat(privacy || rca, missingRca, EXIT.malformed);
      if (replay && !privacy) requireThat(rca.runId === RUN_ID, 'No pending L3 for this run');
      // Retain the diagnosis and exact notice across a lost reply or another run.
      if (!privacy && !pending) {
        delete incident.noticed;
        const budget = experiment ? 'Experiment did not produce a publishable verdict.' : `Implementation attempts: ${incident.count}.`;
        incident.l3 = { runId: RUN_ID, dag: DELIVERY_DAG, rca, title: `Bloqueado: ${lane.LANE_NAME} #${number} — ${issue.title}`,
          message: `${identity}${lane.GH_REPO}#${number} needs Pones: ${rca.reason}\n\n` +
            `${budget} Remove the \`blocked\` label to retry.\n\n` +
            (writtenReason ? `## Written block\n\n${writtenReason}\n\n` : '') +
            `${incident.history.map(h => `## ${h.level.toUpperCase()}: ${h.route}\n\n${historyBrief(h)}`).join('\n\n')}\n\nRun artifacts: ${run}\n` };
        save();
      }
      // Resume the proposal for the diagnosis's run, not for a newer run
      // that happens to be finishing the pending L3.
      if (!experiment && !writtenBlock && !privacy && !incident.l3.issueCommentUrl) {
        const { runId, dag } = incident.l3;
        const sourceDag = dag || lane.LANE_NAME;
        const sourceRun = runId === RUN_ID ? run : deliveryRunDir(state, sourceDag, runId);
        const block = json(join(sourceRun, 'harness-block.json'));
        if (block?.kind === 'task' && block.step === 'implement' && block.run_id === runId &&
            block.dag === sourceDag && String(block.issue) === String(number) && typeof block.issueComment === 'string') {
          const url = postIssueProposal(lane.GH_REPO, number, sourceDag, runId, block.issueComment);
          incident.l3.issueCommentUrl = url;
          incident.l3.message += `\nOwner review proposal: ${url}\n`;
          save();
        }
      }
      // Confirm the notice before the label: a labeled issue is never selected again.
      if (!incident.noticed) {
        const { runId, dag, title, message, step: failedStep, exitCode } = incident.l3;
        notify({ lane: laneFile, project: lane.REPO_ROOT, runId, dag, issue: number,
          purpose: privacy ? blockPrivacyEvent : undefined,
          title: privacy ? `Bloqueado: ${lane.LANE_NAME} #${number}` : title,
          message: privacy ? `El filtro de privacidad rechazó el motivo del bloqueo. No se incluyó el motivo.\n\n` +
            `Lane: ${lane.LANE_NAME}\nIssue: #${number}\nStep: ${failedStep}\nRun: ${runId}\nExit: ${exitCode}\nEvent: ${blockPrivacyEvent}\n\n` +
            'No se añadió la etiqueta `blocked`: falta un diagnóstico de L2.' : message,
          thread: join(state, `t3-thread-issue-${number}${privacy ? '-privacy' : ''}`),
          receipt: join(privacy ? join(dirname(run), runId) : deliveryRunDir(state, dag, runId), 'l3-notice.json') });
        incident.noticed = true;
        save();
      }
      requireThat(!privacy, missingRca, EXIT.malformed);
      const held = () => {
        const { labels } = JSON.parse(command('gh', ['issue', 'view', number, '--repo', lane.GH_REPO, '--json', 'labels']));
        requireThat(Array.isArray(labels) && labels.every(label => typeof label?.name === 'string'), 'Cannot confirm issue labels', EXIT.transient);
        return labels.some(label => label.name.toLowerCase() === 'blocked');
      };
      if (!held()) {
        command('gh', ['issue', 'edit', number, '--repo', lane.GH_REPO, '--add-label', 'blocked']);
        requireThat(held(), 'Could not confirm the L3 hold', EXIT.transient);
      }
      // dispatch's census of blocked issues reads this receipt.
      write(receiptFile, { digest, runId: RUN_ID, noticeRun: incident.l3.runId, rca });
      settleHold();
      break;
    }
    default: requireThat(false, 'recover resume|record|stage|route|finish|settle|experiment-start|experiment-stage|experiment-route|wait|l3', EXIT.usage);
  }
}

function postIssueProposal(repo, number, dag, runId, proposal) {
  const marker = `<!-- workflow-kit:${dag}:${runId}:task-proposal -->`;
  const endpoint = `repos/${repo}/issues/${number}/comments`;
  const pages = parseJson(command('gh', ['api', '--paginate', '--slurp', `${endpoint}?per_page=100`]));
  requireThat(Array.isArray(pages) && pages.length > 0 && pages.every(Array.isArray), 'Invalid issue comments response', EXIT.transient);
  const existing = pages.flat().find(comment => typeof comment?.body === 'string' && comment.body.trimEnd().endsWith(marker));
  const body = `## Owner review proposal — run ${runId}\n\n${proposal}\n\n${marker}`;
  const comment = existing ?? parseJson(command('gh', ['api', '--method', 'POST', endpoint, '--input', '-'], JSON.stringify({ body })));
  requireThat(typeof comment?.html_url === 'string' && comment.html_url, 'Could not confirm issue proposal comment URL', EXIT.transient);
  return comment.html_url;
}

// The open issue that a WAIT names, undefined if it names none, or false if
// that issue cannot hold this one.
function blocker(reason, lane, number) {
  const [, repo, id] = /^(?:https:\/\/github\.com\/)?([\w.-]+\/[\w.-]+)(?:#|\/issues\/)([1-9]\d*)\b/.exec(reason) ?? [];
  if (!id) return undefined;
  if (repo.toLowerCase() === lane.GH_REPO.toLowerCase() && Number(id) === Number(number)) return false;
  const { state: status, url } = JSON.parse(command('gh', ['issue', 'view', id, '--repo', repo, '--json', 'state,url']));
  return status === 'OPEN' && url;
}

// Return the failed check, or undefined when the proposal passes both controls.
function proven(dir, worktree, base) {
  for (const name of ['repro.sh', 'proposal.patch']) {
    if (!existsSync(join(dir, name))) return `Missing ${name}`;
  }
  const scratch = mkdtempSync(join(tmpdir(), 'l2-'));
  try {
    const copy = join(scratch, 'repo');
    if (base) {
      mkdirSync(copy);
      // Materialize the pinned tree without changing the live index or branch.
      const env = { ...gitEnv(), GIT_INDEX_FILE: join(scratch, 'index') };
      for (const args of [['read-tree', base], ['checkout-index', '--all', `--prefix=${copy}/`]]) {
        const result = gitRun(worktree, args, { env });
        requireThat(result.status === 0, `Could not materialize the L2 proof checkout: git ${args[0]} failed`, EXIT.unavailable);
      }
    } else {
      // A .git file in a linked worktree can point back to the live repository.
      cpSync(worktree, copy, { recursive: true, verbatimSymlinks: true, filter: path => basename(path) !== '.git' });
    }
    // Supply a local Git root without checking out or staging over the proof files.
    git(copy, ['init', '--quiet', '--template=']);
    const env = gitEnv();
    const repro = () => spawnSync('bash', [join(dir, 'repro.sh')], { cwd: copy, env, stdio: 'ignore' });
    const exit = result => result.status === null ? (result.signal ?? result.error?.message ?? 'no exit code') : `exit ${result.status}`;
    const before = repro();
    if (before.status !== 1) return `repro.sh before patch: expected exit 1, got ${exit(before)}`;
    const apply = gitRun(copy, ['apply', join(dir, 'proposal.patch')], { stdio: ['ignore', 'pipe', 'pipe'] });
    if (apply.status !== 0) return `git apply failed: ${apply.stderr.toString('utf8').trim() || `exit ${apply.status}`}`;
    const after = repro();
    if (after.status !== 0) return `repro.sh after patch: expected exit 0, got ${exit(after)}`;
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}
