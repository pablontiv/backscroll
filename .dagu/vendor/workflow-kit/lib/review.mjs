import { createHash } from 'node:crypto';
import { finalLine } from './runtime.mjs';

export const evidenceDigest = bytes => createHash('sha256').update(bytes).digest('hex');
export const matchesEvidence = (bytes, digest) => evidenceDigest(bytes) === digest;

// Callers own their wire lines and what an accepted decision authorizes.
// Prose is allowed only where the caller's protocol allows it. A seal is
// never inferred from prose, nor can an earlier seal override a later one.
/** @param {string} output @param {{marker: string, accepted: string[], seal?: string, exact?: boolean}} protocol */
export function checkDecision(output, { marker, accepted, seal, exact = false }) {
  const lines = output.split(/\r?\n/);
  const count = prefix => lines.filter(line => line.replace(/^[ \t]+/, '').toUpperCase().startsWith(prefix)).length;
  const decision = finalLine(output);
  if (!accepted.includes(decision) || count(marker) !== 1) return { decision, problem: 'decision' };
  if (seal && (count('REPORT SHA256:') !== 1 || !lines.includes(seal))) return { decision, problem: 'seal' };
  if (exact) {
    const expected = seal ? `${seal}\n${decision}` : decision;
    const source = seal ? output.replaceAll('\r\n', '\n') : output;
    if (source !== expected && source !== `${expected}\n`) return { decision, problem: 'extra' };
  }
  return { decision };
}
