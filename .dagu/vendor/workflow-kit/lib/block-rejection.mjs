import { join } from 'node:path';
import { json } from './escalation.mjs';
import { EXIT } from './runtime.mjs';

export const blockPrivacyEvent = 'blocked-reason-privacy-rejected';
export const blockRejectionFile = 'harness-block-rejection.json';

// Only match explicit evidence from this implementation step. Do not pass the
// file through to recovery: reconstruct the event from the matched fields.
export function implementationBlockRejection(run, runId, issue) {
  const signal = json(join(run, blockRejectionFile));
  if (signal?.event === blockPrivacyEvent && signal.runId === runId && String(signal.issue) === String(issue) &&
      signal.step === 'implement' && signal.exitCode === EXIT.malformed) {
    return { event: blockPrivacyEvent, runId, issue: String(issue), step: 'implement', exitCode: EXIT.malformed };
  }
}
