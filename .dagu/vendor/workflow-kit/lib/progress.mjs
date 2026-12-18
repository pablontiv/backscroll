const outcomes = ['missing', 'pending', 'ready', 'failed'];
const mergeStates = ['CLEAN', 'BLOCKED', 'UNKNOWN', 'UNSTABLE', 'HAS_HOOKS', 'BEHIND', 'DIRTY', 'CONFLICTING'];
const integer = (value, min = 0, max = Number.MAX_SAFE_INTEGER) =>
  Number.isSafeInteger(value) && value >= min && value <= max ? value : undefined;

/**
 * Call only after a real probe finishes. Phase is a caller-owned literal, not probe data.
 * @param {string} phase
 * @param {{expected: number | null, present: number | null, state: string, httpStatus?: number,
 *   exitStatus?: number, mergeState?: string, elapsedMs?: number, remainingMs?: number}} probe
 */
export function emitProgress(phase, { expected, present, state, httpStatus, exitStatus, mergeState, elapsedMs, remainingMs }) {
  if (typeof phase !== 'string' || !/^[a-z][a-z0-9_]{0,47}$/.test(phase)) return;
  // Project only counts and known statuses; provider messages, check names,
  // headers and environment values have no place in a progress record.
  const record = {
    event: 'wait_progress', timestamp: new Date().toISOString(), phase,
    expected: integer(expected) ?? null, present: integer(present) ?? null,
    lastProbe: {
      state: outcomes.includes(state) ? state : 'unknown',
      httpStatus: integer(httpStatus, 100, 599), exitStatus: integer(exitStatus, 0, 255),
    },
    mergeState: mergeStates.includes(mergeState) ? mergeState : undefined,
    elapsedMs: integer(elapsedMs), remainingMs: integer(remainingMs),
  };
  process.stderr.write(`${JSON.stringify(record)}\n`);
}
