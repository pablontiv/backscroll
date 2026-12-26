import { identifier } from './runtime.mjs';

const activeStates = ['running', 'queued', 'waiting'];
export const activeRunFilter = activeStates.join(',');
export const activeRunLimit = 1000;

export function activeRunStatus(dag, run, getStatus) {
  const state = run?.statusLabel || run?.status;
  if (!activeStates.includes(state) ||
    typeof run.dagRunId !== 'string' || !identifier.test(run.dagRunId)) return;
  const status = getStatus(run.dagRunId);
  if (status?.dagRunId === run.dagRunId && status.name === dag && status.status === state &&
    Array.isArray(status.steps) && status.steps.length > 0 &&
    status.steps.every(step => typeof step?.name === 'string' && step.name && typeof step.status === 'string' && step.status)) return status;
}

// The wait step identifies a service even after it has selected an issue.
export const isServiceStatus = status => status.steps.some(step => step.name === 'wait_for_issue');

// A service is idle only while waiting for selection, before reservation.
export function isIdleServiceStatus(status) {
  if (status?.status !== 'running') return false;
  const [first, ...rest] = status.steps;
  return first.name === 'wait_for_issue' && first.status === 'running' &&
    rest.some(step => step.name === 'reserve') && rest.every(step => step.status === 'not_started');
}
