// Escalation ladder on top of the ordinary Delivery ledger. No second
// implementation, gate or QA engine: L1 and L2 only add a diagnosis and budget.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { probeStage } from './attempt.mjs';
import { recordCooldown } from './cooldown.mjs';
import { command, emit, json, notify, parseRoute, read, role, write } from './escalation.mjs';
import { EXIT, requireThat } from './runtime.mjs';

/** @param {string[]} args Dagu passes everything but the step in the environment. */
export function recover([step]) {
  const { DAGU_DIR, RUN_ID, LEVEL, SESSIONS, WORKTREE, MAX_ATTEMPTS, ANSWER } = process.env;
  const run = dirname(DAGU_DIR);
  const state = dirname(dirname(run));
  // Four waits of 15 minutes for something that is not an issue.
  const maxWaits = 4;
  const ledgerFile = join(run, 'attempt-ledger.json');
  const issue = json(join(run, 'issue.json'));
  const number = json(join(run, 'reservation.json')).issue;
  const digest = createHash('sha256').update(issue.body).digest('hex');
  const incidentFile = join(state, 'incidents', `${number}.json`);
  const receiptFile = join(state, 'incidents', `${number}.l3.json`);
  const saved = json(incidentFile);
  const incident = saved?.digest === digest ? saved : { digest, count: 0, history: [] };
  const ledger = json(ledgerFile);
  const save = () => write(incidentFile, incident);
  const lane = Object.fromEntries(read(join(DAGU_DIR, 'lane.env')).split('\n').filter(l => /^\w+=/.test(l)).map(l => l.split(/=(.*)/s)));

  const brief = (last, rejection = '') => `${last.level.toUpperCase()} diagnosis\n${last.brief}\n\nLatest rejection\n${rejection}`;

  switch (step) {
    // A new run of the same unchanged issue continues its budget.
    case 'resume':
      rmSync(receiptFile, { force: true });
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
      const spent = ledger.count >= Number(MAX_ATTEMPTS);
      emit({ investigate: !spent });
      if (spent) break;
      const dir = join(SESSIONS, LEVEL);
      write(join(dir, 'role.md'), role(LEVEL));
      write(join(dir, 'case.md'), `# ${lane.GH_REPO}#${number}\n\n${issue.title}\n\n${issue.body}\n\n` +
        `## Last result\n\n${ledger.result.outcome} at ${ledger.result.stage} after ${ledger.count} attempts\n\n${ledger.diagnostics ?? ledger.summary}\n\n` +
        `## Earlier interventions\n\n${incident.history.map(h => `### ${h.level}: ${h.route}\n${h.brief}`).join('\n\n') || 'None.'}\n`);
      break;
    }
    case 'route': {
      const answer = read(ANSWER).trim();
      let { route, reason } = parseRoute(answer, ['RETRY', 'WAIT', 'HUMAN']);
      let on;
      // A probe proves itself: its controls run before it judges the candidate.
      const probe = ledger.result.stage === probeStage;
      if (LEVEL === 'l2' && route === 'RETRY' && !probe && !proven(SESSIONS, WORKTREE)) route = 'UNPROVEN';
      if (route === 'WAIT') {
        on = blocker(reason, lane, number);
        if (on === false) route = 'STALE';
        else if (!on && (incident.waits = (incident.waits ?? 0) + 1) >= maxWaits) route = 'STALLED';
      }
      if (on || !['WAIT', 'STALLED'].includes(route)) incident.waits = 0;
      incident.history.push({ run: RUN_ID, level: LEVEL, route, reason, on, brief: answer });
      incident.count = ledger.count;
      const retry = route === 'RETRY';
      const diagnostics = brief(incident.history.at(-1), ledger.diagnostics);
      if (retry && probe) incident.probe = diagnostics;
      save();
      if (retry) {
        // Same ledger, same counters: Delivery sees one more rejection to fix.
        write(ledgerFile, { ...ledger, revalidate: probe, probe: incident.probe, result: { ...ledger.result, outcome: 'retry' }, diagnostics });
      }
      emit({ retry });
      break;
    }
    case 'finish':
    case 'settle': {
      const last = incident.history.findLast(h => h.run === RUN_ID);
      const { outcome, commit = '' } = ledger.result;
      Object.assign(incident, { count: ledger.count, summary: ledger.summary, diagnostics: ledger.diagnostics });
      save();
      let next;
      if (outcome === 'pass') {
        next = 'pass';
        // Reopening the issue starts a new budget.
        rmSync(incidentFile, { force: true });
      }
      else if (last?.route === 'WAIT') next = 'wait';
      else if (last?.route === 'HUMAN') next = 'l3';
      else next = LEVEL === 'l1' ? 'l2' : 'l3';
      emit({ next, commit });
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
      const last = incident.history.at(-1);
      // Notify before the label: a labeled issue is never selected again.
      if (!incident.noticed) {
        notify({ lane: join(DAGU_DIR, 'lane.env'), project: lane.REPO_ROOT,
          title: `Bloqueado: ${lane.LANE_NAME} #${number} — ${issue.title}`, thread: join(state, `t3-thread-issue-${number}`), runId: RUN_ID, issue: number,
          message: `${lane.GH_REPO}#${number} needs Pones: ${last?.route === 'HUMAN' ? last.reason : 'L1 and L2 did not resolve it.'}\n\n` +
            `Implementation attempts: ${incident.count}. Remove the \`blocked\` label to give it a new budget.\n\n` +
            `${incident.history.map(h => `## ${h.level.toUpperCase()}: ${h.route}\n\n${h.brief}`).join('\n\n')}\n\nRun artifacts: ${run}\n` });
        incident.noticed = true;
        save();
      }
      command('gh', ['issue', 'edit', number, '--repo', lane.GH_REPO, '--add-label', 'blocked']);
      // dispatch's census of blocked issues reads this receipt.
      write(receiptFile, { runId: RUN_ID });
      write(incidentFile, { digest, count: 0, history: [], diagnostics: incident.history.map(h => h.brief).join('\n\n') });
      break;
    }
    default: requireThat(false, 'recover resume|record|stage|route|finish|settle|wait|l3', EXIT.usage);
  }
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

// L2 must show its proposal working: repro.sh fails on the checkout as it is
// and passes with proposal.patch. The script decides, not another model.
function proven(sessions, worktree) {
  const dir = join(sessions, 'l2');
  if (!['repro.sh', 'proposal.patch'].every(name => existsSync(join(dir, name)))) return false;
  const scratch = mkdtempSync(join(tmpdir(), 'l2-'));
  try {
    const copy = join(scratch, 'repo');
    cpSync(worktree, copy, { recursive: true });
    rmSync(join(copy, '.git'), { recursive: true, force: true });
    const repro = () => spawnSync('bash', [join(dir, 'repro.sh')], { cwd: copy, stdio: 'ignore' }).status;
    if (repro() !== 1) return false;
    if (spawnSync('git', ['apply', join(dir, 'proposal.patch')], { cwd: copy }).status !== 0) return false;
    return repro() === 0;
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}
