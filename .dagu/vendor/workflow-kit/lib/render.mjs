import { statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { loadLane } from './lane.mjs';
import { EXIT, options, requireThat, run } from './runtime.mjs';
import { renderTemplate } from './template.mjs';

export function render(args) {
  const { values } = options(args, { lane: { type: 'string' }, experiment: { type: 'boolean' },
    diff: { type: 'boolean' }, help: { type: 'boolean' } });
  if (values.help) {
    console.log('Usage: workflow-kit render [--lane FILE] [--experiment] [--diff]');
    return;
  }

  const lane = loadLane(values.lane ?? process.env.LANE_ENV ?? '.dagu/lane.env');
  const suffix = values.experiment ? '-experiment.yaml' : '.yaml';
  const body = renderTemplate(`lane${suffix}`, lane);
  if (!values.diff) {
    process.stdout.write(body);
    return;
  }

  // Compare in the checkout containing lane.env, not the stable REPO_ROOT.
  const name = `${lane.name}${suffix}`;
  const current = join(dirname(lane.laneFile), name);
  requireThat(statSync(current, { throwIfNoEntry: false })?.isFile(), `No current DAG file at ${current}`, EXIT.unavailable);
  const { status } = run('diff', ['-u', '--label', `current/${name}`, '--label', `rendered/${name}`, '--', current, '-'],
    { input: body, stdio: ['pipe', 'inherit', 'inherit'] });
  requireThat(status === 0 || status === 1, `Could not compare DAG ${current} (diff exited ${status})`, EXIT.unavailable);
  return status;
}
