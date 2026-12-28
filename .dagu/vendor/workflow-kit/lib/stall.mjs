// An infrastructure failure costs no attempt and retries every 15 minutes
// without a model. After four equal failures in a row, about an hour, L1 looks
// at it once, then L2, then Pones. A different failure starts a new count.
// "Equal" means the same failing steps and exit codes. The lane counts failures
// with no completed run in between; each issue also counts its own, so an issue
// that always fails is found while others complete.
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
      const signature = [...(FAILED_STEPS ?? '').split(/\s+/).filter(step => /^\w+:[1-9]\d*$/.test(step)),
        ...['provider-unavailable', 'attempt-unavailable'].filter(name => existsSync(join(run, name)))].join(' ') || 'unknown';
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
        // The step can retry, but that is not a new failure after a notice.
        if (previous?.signature === signature && previous.runs.at(-1) === RUN_ID) continue;
        if (previous?.signature !== signature || (previous.noticed && !stillOpen(previous))) {
          stalls[scope] = { signature, count: 0, issues: [], runs: [], briefs: [] };
        }
        const stall = stalls[scope];
        stall.count++;
        stall.runs = [...stall.runs, RUN_ID].slice(-every);
        if (!stall.issues.includes(issue)) stall.issues.push(issue);
      }
      // Pones already knows about a noticed scope; the other one still counts.
      stalls.active = ['lane', issue].filter(scope => !stalls[scope].noticed)
        .sort((a, b) => stalls[b].count - stalls[a].count)[0] ?? 'lane';
      save();
      const stall = current();
      const level = stall.noticed || stall.count % every ? 'none' : ['l1', 'l2', 'l3'][stall.count / every - 1] ?? 'l3';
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
      const id = notify({ lane: laneFile, project: root,
        title: `Fábrica detenida: ${name} — ${stall.signature}`, thread, runId: RUN_ID, trackOpen: true,
        // Two unknown failures are not known to be the same one.
        signature: stall.signature === 'unknown' ? undefined : stall.signature,
        message: `The ${name} lane failed ${stall.count} times in a row with the same error: ${stall.signature}\n\n` +
          `Issues: ${stall.issues.map(number => `#${number}`).join(', ')}. Last runs: ${stall.runs.join(', ')}.\n` +
          `It keeps retrying every 15 minutes and resumes by itself once the cause is fixed.\n\n` +
          `${stall.briefs.map(b => `## ${b.level.toUpperCase()}: ${b.route}\n\n${b.brief}`).join('\n\n')}\n` });
      // Each scope remembers the notice that silenced it, not the last
      // thread that happened to be used for the lane.
      for (const scope of ['lane', issue]) {
        const covered = stalls[scope];
        if (covered?.runs.at(-1) === RUN_ID && !covered.noticed) {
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

  function stage(level, stall) {
    write(join(work, level, 'role.md'), role('stall'));
    write(join(work, level, 'case.md'), `# ${name} failed ${stall.count} times in a row\n\n` +
      `Failing steps and exit codes: ${stall.signature}\n\nIssues: ${stall.issues.map(number => `#${number}`).join(', ')}\n\n` +
      `Last runs (\`dagu --context ${daguContext()} status ${name} --run-id RUN\`), newest last:\n${stall.runs.map(id => `- ${id}`).join('\n')}\n\n` +
      `## Earlier levels\n\n${stall.briefs.map(b => `### ${b.level}: ${b.route}\n${b.brief}`).join('\n\n') || 'None.'}\n`);
  }
}
