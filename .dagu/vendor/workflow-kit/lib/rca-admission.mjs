import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { unsafeText } from './experiment-report.mjs';
import { readJson } from './lane.mjs';
import { text } from './runtime.mjs';

const field = value => text(value) && value.length <= 1200 && !unsafeText(value);
const decisionKinds = ['scope', 'spending', 'permission', 'physical', 'safety'];
const terminalOutcomes = ['failed', 'ineffective', 'not-applicable'];

// Only a trusted recovery worker may publish this incident-bound record. It is
// separate from the analyst verdict, attempt counters, and notice receipts.
export function recoveryEvidencePath(queue, identity) {
  return join(queue, 'recovery-evidence', `${createHash('sha256').update(identity).digest('hex')}.json`);
}

export function recoveryAdmission(c) {
  let evidence;
  try { evidence = readJson(recoveryEvidencePath(c.queue, c.identity)); }
  catch { return; } // A missing, unreadable or malformed record cannot admit L2.
  if (evidence?.version !== 1 || evidence.incident !== c.identity) return;
  const { decision, actions, remaining } = evidence;
  if (decisionKinds.includes(decision?.kind) && field(decision.request) &&
    field(decision.authorityBoundary) && field(decision.evidence)) {
    return { kind: 'operator', summary: `Operator decision (${decision.kind}): ${decision.request}\n` +
      `Authority boundary: ${decision.authorityBoundary}\nEvidence: ${decision.evidence}` };
  }
  if (!Array.isArray(actions) || !actions.length || actions.length > 12 || !actions.every(action =>
    field(action?.action) && terminalOutcomes.includes(action.outcome) && field(action.evidence)) ||
    !actions.some(action => action.outcome !== 'not-applicable') || !field(remaining)) return;
  return { kind: 'technical', summary:
    `L1 recovery:\n${actions.map(action => `- ${action.action}: ${action.outcome} (${action.evidence})`).join('\n')}\n` +
    `Why remaining authorized options cannot resolve this incident: ${remaining}` };
}
