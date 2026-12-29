// An infrastructure failure costs no attempt and retries every 15 minutes
// without a model. Every fourth failure in a streak asks L1, then L2, then Pones.
// The lane counts equal failures (same steps and exit codes) with no completed
// run in between. Each known issue counts all of its own failures, even when
// the signature changes or other issues complete.
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseEnv } from 'node:util';
import { daguContext } from './dagu.mjs';
import { recordCooldown } from './cooldown.mjs';
import { cli, emit, json, notify, parseRoute, read, role, write } from './escalation.mjs';
import { loadLane } from './lane.mjs';
import { noticeThreadOpen } from './notify.mjs';
import { EXIT, positive, requireThat } from './runtime.mjs';

const every = 4;
// State written before mixed streaks stored just the most recent signature.
const signaturesOf = stall => stall.signatures ?? [stall.signature];
const levels = ['none', 'l1', 'l2', 'l3'];
const dueLevel = stall => stall.noticed || stall.count % every ? 0 : Math.min(stall.count / every, 3);

/** @param {string[]} args Dagu passes everything but the step in the environment. */
export function stall([step]) {
  const { BOOTSTRAP, DAGU_DIR, RUN_ID, SELECTED_ISSUE, REQUESTED_ISSUE, FAILED_STEPS, LEVEL, ANSWER } = process.env;
  const run = dirname(DAGU_DIR);
  const state = dirname(dirname(run));
  const file = join(state, 'stalls.json');
  // 0 is a failure before any issue was known.
  const issue = [SELECTED_ISSUE, REQUESTED_ISSUE].find(value => positive.test(value ?? '')) ?? '0';
  // {active, lane, [issue]}: one count per scope, and the scope being escalated.
  const stalls = json(file) ?? {};
  const save = () => write(file, stalls);
  const work = join(state, 'stalls', RUN_ID);
  const current = () => stalls[stalls.active];
  const subject = () => ['lane', '0'].includes(stalls.active) ? `The ${name} lane` : `${name} issue #${stalls.active}`;
  const laneFile = join(BOOTSTRAP, 'lane.env');
  const { LANE_NAME: name, REPO_ROOT: project } = parseEnv(read(laneFile));
  const thread = join(state, 'stalls', 't3-thread');

  switch (step) {
    case 'failed': {
      // The issue stopped being eligible: not a failure.
      if (existsSync(join(run, 'selection-stop.json'))) { decide('none'); break; }
      // Pace the next retry first: nothing after this may lose it.
      if (issue !== '0') {
        try { recordCooldown(state, issue, RUN_ID); }
        catch (error) { console.error(`workflow-kit: could not record retry pacing: ${error.message}`); }
      }
      const steps = (FAILED_STEPS ?? '').split(/\s+/).filter(step => /^\w+:[1-9]\d*$/.test(step));
      // dag.run can hide the child's exit 124 behind a generic failure.
      const deadlineFile = join(run, 'attempt-ci-deadline');
      const deadline = existsSync(deadlineFile) && read(deadlineFile).trim();
      const exits = /^(branch_ci|deliver|deliver_integrated):124$/.test(deadline || '')
        ? [...new Set([...steps.filter(step => !/^(implement|l1|l2):\d+$/.test(step)), deadline])]
        : steps;
      const signature = [...exits, ...['provider-unavailable', 'attempt-unavailable'].filter(name => existsSync(join(run, name)))].join(' ') || 'unknown';
      const open = new Map();
      function stillOpen(stall) {
        // Older state had only a shared pointer. Retain it with this scope
        // once observed so a later notice cannot redirect the lookup.
        if (stall.noticeThread === undefined) {
          try { stall.noticeThread = read(thread).split(/\r?\n/, 1)[0]; }
          catch { stall.noticeThread = null; }
        }
        const id = stall.noticeThread;
        if (!open.has(id)) open.set(id, noticeThreadOpen(project, id));
        return open.get(id);
      }
      for (const scope of ['lane', issue]) {
        const previous = stalls[scope];
        const countsChanges = scope !== 'lane' && scope !== '0';
        // A retry of the failure handler is not a new failed run.
        if (previous?.runs.at(-1) === RUN_ID) continue;
        if (!previous || (!countsChanges && previous.signature !== signature) || (previous.noticed && !stillOpen(previous))) {
          stalls[scope] = { signature, count: 0, issues: [], runs: [], briefs: [] };
        }
        const stall = stalls[scope];
        if (countsChanges) stall.signatures = [...new Set([...signaturesOf(stall), signature])];
        stall.signature = signature;
        stall.count++;
        stall.runs = [...stall.runs, RUN_ID].slice(-every);
        if (!stall.issues.includes(issue)) stall.issues.push(issue);
      }
      // Mixed streaks can cover different failures, so neither should hide a
      // level due on the other. For equal errors keep the existing count order
      // so an issue inside a longer lane streak doesn't repeat its escalation.
      const mixed = signaturesOf(stalls[issue]).length > 1;
      stalls.active = ['lane', issue].filter(scope => !stalls[scope].noticed).sort((a, b) =>
        (mixed ? dueLevel(stalls[b]) - dueLevel(stalls[a]) : 0) || stalls[b].count - stalls[a].count)[0] ?? 'lane';
      save();
      const stall = current();
      const level = levels[dueLevel(stall)];
      if (level === 'l1' || level === 'l2') stage(level, stall);
      decide(level);
      break;
    }
    // Each level answers once; whatever does not clear by itself goes up now.
    case 'route': {
      const stall = current();
      const answer = existsSync(ANSWER) ? read(ANSWER).trim() : '';
      const { route, reason } = parseRoute(answer, ['RETRY', 'FIX', 'HUMAN']);
      stall.briefs.push({ level: LEVEL, route, reason, brief: answer || 'No answer: the investigation itself failed.' });
      save();
      if (LEVEL === 'l1') stage('l2', stall);
      emit({ next: route === 'RETRY' ? 'none' : route === 'HUMAN' || LEVEL === 'l2' ? 'l3' : 'l2' });
      break;
    }
    case 'l3': {
      const { root } = loadLane(laneFile);
      const stall = current();
      const signatures = signaturesOf(stall);
      const mixed = signatures.length > 1;
      const id = notify({ lane: laneFile, project: root,
        title: `Fábrica detenida: ${name} — ${mixed ? `#${issue}: changing errors` : stall.signature}`, thread, runId: RUN_ID, trackOpen: true,
        // Do not deduplicate an unknown failure, or a mixed streak by just its last error.
        signature: signatures.includes('unknown') ? undefined : mixed ? JSON.stringify([issue, [...signatures].sort()]) : stall.signature,
        message: `${subject()} failed ${stall.count} times in a row.\n\n${describeFailures(stall)}\n\n` +
          `Issues: ${stall.issues.map(number => `#${number}`).join(', ')}. Last runs: ${stall.runs.join(', ')}.\n` +
          `It keeps retrying every 15 minutes and resumes by itself once the cause is fixed.\n\n` +
          `${stall.briefs.map(b => `## ${b.level.toUpperCase()}: ${b.route}\n\n${b.brief}`).join('\n\n')}\n` });
      // Each scope remembers the notice that silenced it, not the last
      // thread that happened to be used for the lane.
      for (const scope of ['lane', issue]) {
        const covered = stalls[scope];
        if (covered?.runs.at(-1) === RUN_ID && !covered.noticed && signaturesOf(covered).every(signature => signatures.includes(signature))) {
          Object.assign(covered, { noticed: true, noticeThread: id || null });
        }
      }
      save();
      break;
    }
    // A completed run ends the lane's streak and its own issue's.
    case 'clear':
      if (stalls.lane || stalls[issue]) {
        delete stalls.lane;
        delete stalls[issue];
        save();
      }
      break;
    default: requireThat(false, 'stall failed|route|l3|clear', EXIT.usage);
  }

  // Later steps use the kit that got this far.
  function decide(level) { emit({ level, dir: work, kit: cli, bin: join(dirname(cli), 'bin') }); }

  function describeFailures(stall) {
    return `Failure signatures (steps and exit codes):\n${signaturesOf(stall).map(signature => `- ${signature}`).join('\n')}`;
  }

  function stage(level, stall) {
    write(join(work, level, 'role.md'), role('stall'));
    write(join(work, level, 'case.md'), `# ${subject()} failed ${stall.count} times in a row\n\n` +
      `${describeFailures(stall)}\n\nIssues: ${stall.issues.map(number => `#${number}`).join(', ')}\n\n` +
      `Last runs (\`dagu --context ${daguContext()} status ${name} --run-id RUN\`), newest last:\n${stall.runs.map(id => `- ${id}`).join('\n')}\n\n` +
      `## Earlier levels\n\n${stall.briefs.map(b => `### ${b.level}: ${b.route}\n${b.brief}`).join('\n\n') || 'None.'}\n`);
  }
}
