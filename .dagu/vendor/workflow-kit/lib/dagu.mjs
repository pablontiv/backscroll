import { createHash } from 'node:crypto';
import { checked, EXIT, identifier, requireThat } from './runtime.mjs';

// Set on the worker host, not in lane.env: the same lane can also run locally.
export function daguContext() {
  const context = process.env.WORKFLOW_KIT_DAGU_CONTEXT || 'local';
  requireThat(/^[\w.-]+$/.test(context), 'Invalid WORKFLOW_KIT_DAGU_CONTEXT');
  return context;
}

export const remoteDagu = () => daguContext() !== 'local';

export function dagu(args) {
  const context = daguContext();
  requireThat(context === 'local' || ['enqueue', 'history', 'status', 'retry'].includes(args[0]),
    `Dagu ${args[0]} is not a remote kit operation`);
  const binary = [process.env.DAGU_BIN, process.env.DAGU_EXECUTABLE]
    .find(value => value && !/^\$\{[^}]+\}$/.test(value));
  return checked(binary ?? 'dagu', ['--context', context, ...args], EXIT.transient,
    { stdio: ['ignore', 'pipe', 'pipe'] });
}

export function dispatchAfterRun([lane, runId, ...extra]) {
  requireThat(lane && runId && !extra.length && identifier.test(lane) && identifier.test(runId),
    'dispatch-after-run DAG_NAME RUN_ID');
  // A handler replay or an uncertain response must not trigger a second scan.
  const id = 'dispatch-' + createHash('sha256').update(`${lane}:${runId}`).digest('hex').slice(0, 32);
  try {
    dagu(['enqueue', 'dispatch', '--run-id', id, '--params', `TRIGGER_DAG=${lane}`]);
  } catch (error) {
    let existing;
    try { existing = JSON.parse(dagu(['status', 'dispatch', '--run-id', id, '--format', 'json'])); }
    catch { throw error; }
    if (existing?.name !== 'dispatch' || existing?.dagRunId !== id) throw error;
  }
}
