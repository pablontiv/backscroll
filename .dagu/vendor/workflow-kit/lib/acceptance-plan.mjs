import { acceptanceLines, expectedOutcome, parseSections } from './issue-shape.mjs';

// Only flag recognizable gaps. A syntax check cannot decide whether arbitrary
// prose actually proves the goal; that judgment still belongs to independent QA.
const placeholder = /^(?:tbd|todo|to be (?:determined|confirmed)|(?:it |everything )?works(?: as (?:expected|intended))?|as (?:expected|intended)|(?:the )?(?:correct|expected) (?:result|output|behavior))[.!?]*$/i;

export function acceptancePlan(body) {
  const parsed = parseSections(body);
  const checks = acceptanceLines(parsed);
  const findings = [];
  if (!checks.length) {
    findings.push('State at least one acceptance check and its observable Expected result.');
  }
  if ([...parsed.duplicates].some(name => name.toLowerCase() === 'acceptance criteria')) {
    findings.push('Identify the authoritative Acceptance criteria section.');
  }
  for (const { check, number } of checks) {
    if (check === undefined) {
      findings.push(`Line ${number}: state the check and its Expected result on one checklist line.`);
    } else {
      const expected = expectedOutcome(check);
      if (!expected || placeholder.test(expected)) {
        findings.push(`Line ${number}: specify the observable Expected result that distinguishes pass from fail.`);
      }
    }
  }
  return { status: findings.length ? 'hold' : 'ready', criteria: checks.map(({ line }) => line), findings };
}
