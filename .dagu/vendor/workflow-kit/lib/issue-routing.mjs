import { realpathSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { checked, EXIT, lstat, requireThat } from './runtime.mjs';

// The classifier is lane policy, not code from the issue or candidate checkout.
export function issueRouting(config, lanePath = config.lanePath, continuing = false) {
  const script = config.env.EXPERIMENT_CLASSIFIER;
  if (!script) return;
  requireThat(config.experimentContinueDelivery && !config.deliverIntegrated && !config.inline &&
    config.env.EXPERIMENT_WITH_DELIVERY !== 'true', 'EXPERIMENT_CLASSIFIER requires shared experiment continuation');
  const file = resolve(lanePath, script);
  requireThat(!isAbsolute(script) && file.startsWith(`${lanePath}/`) && lstat(file)?.isFile() &&
    realpathSync(file).startsWith(`${realpathSync(lanePath)}/`),
  'EXPERIMENT_CLASSIFIER must name a file within the lane .dagu directory');
  return {
    continuing,
    manualExperiment: config.experimentLiveHost,
    classify({ number, body }) {
      requireThat(typeof body === 'string', 'Cannot classify unreadable issue body', EXIT.transient);
      const route = checked('bash', ['--noprofile', '--norc', file], EXIT.transient, {
        cwd: dirname(lanePath), env: { PATH: process.env.PATH, ISSUE_NUM: String(number), GH_REPO: config.repo },
        input: body, stdio: ['pipe', 'pipe', 'inherit'],
      }).trim();
      requireThat(route === 'delivery' || route === 'experiment',
        'EXPERIMENT_CLASSIFIER must print delivery or experiment', EXIT.transient);
      return route;
    },
  };
}
