#!/usr/bin/env node
import { daguCheck, main, requireThat } from './lib/runtime.mjs';
import { dagRegistration } from './lib/operational-dags.mjs';
import { select } from './lib/select.mjs';
import { placement } from './lib/placement.mjs';
import { notify } from './lib/t3-notice.mjs';
import { prune } from './lib/prune.mjs';
import { freeze } from './lib/freeze.mjs';
import { agentTelemetry } from './lib/agent-telemetry.mjs';
import { harnessReport } from './lib/harness-report.mjs';
import { experimentReport } from './lib/experiment-report.mjs';
import { supervise } from './lib/process-supervisor.mjs';
import { dispatchAfterRun } from './lib/dagu.mjs';
import { daguGate } from './lib/dagu-gate.mjs';
import { dagRetention } from './lib/retention.mjs';
import { vendor } from './lib/vendor.mjs';
import { kitReconcile } from './lib/kit-reconcile.mjs';
import { setup } from './lib/setup.mjs';
import { scheduledLanding } from './lib/scheduled-landing.mjs';
import { render } from './lib/render.mjs';

import { delivery } from './lib/delivery.mjs';
import { attempt } from './lib/attempt.mjs';
import { prCi } from './lib/pr-ci.mjs';
import { experiment } from './lib/experiment.mjs';
import { reconcileExclusions } from './lib/stranded-exclusions.mjs';
import { issueHygiene } from './lib/issue-hygiene.mjs';
import { route } from './lib/routing.mjs';
import { recover } from './lib/recover.mjs';
import { stall } from './lib/stall.mjs';
import { piScratch } from './lib/delivery-scratch.mjs';
import { reconcileLostDelivery } from './lib/lost-delivery.mjs';

const commands = new Map(Object.entries({ select, placement, notify, route, prune, freeze, delivery, attempt, experiment, vendor, setup, render,
  'issue-hygiene': issueHygiene, 'pr-ci': prCi, 'kit-reconcile': kitReconcile, 'scheduled-landing': scheduledLanding,
  'reconcile-lost-delivery': reconcileLostDelivery, 'reconcile-exclusions': reconcileExclusions,
  'agent-telemetry': agentTelemetry, 'harness-report': harnessReport, 'experiment-report': experimentReport, 'dagu-gate': daguGate,
  'dispatch-after-run': dispatchAfterRun, 'dagu-check': daguCheck, 'dag-registration': dagRegistration, 'dag-retention': dagRetention, 'pi-scratch': piScratch, supervise, recover, stall }));
await main(() => {
  const [command, ...args] = process.argv.slice(2);
  const usage = `Usage: workflow-kit ${[...commands.keys()].join('|')} [ARGS]`;
  if (command === '--help' && !args.length) {
    console.log(usage);
    return;
  }
  const handler = commands.get(command);
  requireThat(handler, usage);
  return handler(args);
});
