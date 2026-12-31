import { dagu } from './dagu.mjs';
import { EXIT, requireThat } from './runtime.mjs';

const laneName = /^[a-z0-9][a-z0-9-]{0,63}$/;
const issueLabel = /^experiment-issue=([1-9][0-9]*)$/;
const statuses = ['not_started', 'queued', 'running', 'waiting', 'failed', 'aborted', 'rejected', 'partially_succeeded'];

// The authority's retained ladder run is the hold. Unlike a local marker or
// a cooldown it is visible on every worker and survives a worker change.
// A red ladder must be retried by ID, not replaced with a new experiment.
export function experimentLadderHolds(lane, readHistory = (dag, flags) =>
  JSON.parse(dagu(['history', dag, '--from', '1970-01-01', '--format', 'json', ...flags]))) {
  requireThat(laneName.test(lane), 'Invalid shared experiment lane');
  const laneLabel = `experiment-lane=${lane}`;
  const rows = readHistory('escalation', ['--labels', laneLabel, '--status', statuses.join(','), '--limit', '1000']);
  requireThat(Array.isArray(rows) && rows.length < 1000, 'Incomplete shared experiment ladder history', EXIT.transient);
  return new Set(rows.map(row => {
    const labels = Array.isArray(row?.labels) ? row.labels : [];
    const issues = labels.map(label => issueLabel.exec(label)).filter(Boolean);
    requireThat(row?.name === 'escalation' && labels.includes(laneLabel) && issues.length === 1 &&
      statuses.includes(row.status), 'Invalid shared experiment ladder history', EXIT.transient);
    return issues[0][1];
  }));
}
