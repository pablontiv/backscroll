import { appendFileSync, closeSync, constants, fstatSync, openSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { blockPrivacyEvent, blockRejectionFile } from './block-rejection.mjs';
import { unsafeText } from './experiment-report.mjs';
import { readBytes } from './lane.mjs';
import { atomicWrite, directory, EXIT, finalLine, identifier, KitError, locked, options, positive, requireThat, text } from './runtime.mjs';

export const issueCommentFile = 'issue-comment.md';
const issueCommentLimit = 4000;

export class InvalidIssueComment extends KitError {
  constructor(reason) { super(EXIT.reject, `${issueCommentFile}: ${reason}`); }
}

function readIssueComment(handoff) {
  let bytes;
  try { bytes = readBytes(join(handoff, issueCommentFile), 4 * issueCommentLimit); }
  catch (error) {
    if (error.code === 'ENOENT') return;
    throw new InvalidIssueComment(`expected a readable regular file of at most ${issueCommentLimit} characters`);
  }
  let comment;
  try { comment = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { throw new InvalidIssueComment('expected valid UTF-8'); }
  if ([...comment].length > issueCommentLimit) throw new InvalidIssueComment(`exceeds ${issueCommentLimit} characters`);
  if (/[\p{Cc}\p{Cf}]/u.test(comment.replace(/[\n\t]/g, ''))) throw new InvalidIssueComment('contains disallowed control characters');
  return comment;
}

export function parseBlock(output, onPrivacyRejection = () => {}) {
  const verdict = finalLine(output);
  if (!/^\s*VERDICT:\s*BLOCKED/i.test(verdict)) return;
  const match = /^VERDICT: BLOCKED (env|tool|task): (\S.*)$/u.exec(verdict);
  const malformed = 'Malformed BLOCKED verdict: expected env, tool, or task and one public-safe reason of at most 500 characters';
  requireThat(match && [...match[2]].length <= 500, malformed, EXIT.malformed);
  if (unsafeText(match[2])) {
    onPrivacyRejection();
    requireThat(false, malformed, EXIT.malformed);
  }
  return { kind: match[1], summary: match[2] };
}

// The implementer claims that the base already meets the issue. This only
// requests an independent review; it never closes the issue by itself.
export function parseDelivered(output) {
  const verdict = finalLine(output);
  if (!/^\s*VERDICT:\s*DELIVERED/i.test(verdict)) return;
  const match = /^VERDICT: DELIVERED ([0-9a-f]{40}): (\S.*)$/u.exec(verdict);
  if (!match || [...match[2]].length > 500 || unsafeText(match[2])) return { malformed: true };
  return { commit: match[1], summary: match[2] };
}

export function recordHarnessBlock({ state, runState, runId, dag, issue, step, artifact, handoff = undefined }) {
  const rejection = join(runState, blockRejectionFile);
  rmSync(rejection, { force: true });
  const fd = openSync(artifact, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let block;
  try {
    requireThat(fstatSync(fd).isFile(), 'Expected a regular response artifact');
    block = parseBlock(readFileSync(fd, 'utf8'), () => {
      directory(runState);
      atomicWrite(rejection, JSON.stringify({ event: blockPrivacyEvent, runId, issue, step, exitCode: EXIT.malformed }));
    });
  } finally { closeSync(fd); }
  if (!block) return EXIT.pass;
  const issueComment = block.kind === 'task' && step === 'implement' && handoff ? readIssueComment(handoff) : undefined;
  state = resolve(state);
  runState = resolve(runState);
  directory(state);
  directory(runState);
  const record = { ts: new Date().toISOString(), run_id: runId, dag, issue, step, ...block, artifact };
  const line = `${JSON.stringify(record)}\n`;
  const log = join(state, 'harness-reports.jsonl');
  locked(`${log}.lock`, () => {
    const fd = openSync(log, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    try {
      const stat = fstatSync(fd);
      requireThat(stat.isFile() && stat.nlink === 1, 'Expected a single-link harness report log');
      appendFileSync(fd, line);
    } finally { closeSync(fd); }
    atomicWrite(join(runState, 'harness-block.json'), issueComment === undefined ? line : `${JSON.stringify({ ...record, issueComment })}\n`);
  });
  // A task block is recorded for lane policy; unlike an environment/tool
  // block it is not an infrastructure error and must not charge an attempt.
  return block.kind === 'task' ? EXIT.pass : EXIT.unavailable;
}

export function harnessReport(args) {
  const { values } = options(args, { state: { type: 'string' }, 'run-state': { type: 'string' },
    'run-id': { type: 'string' }, dag: { type: 'string' }, issue: { type: 'string' }, step: { type: 'string' }, artifact: { type: 'string' } });
  const { state, 'run-state': runState, 'run-id': runId, dag, issue, step, artifact } = values;
  requireThat([state, runState, runId, dag, issue, step, artifact].every(text) && identifier.test(runId) &&
    positive.test(issue) && Number.isSafeInteger(Number(issue)),
  'harness-report --state DIR --run-state DIR --run-id ID --dag NAME --issue NUM --step NAME --artifact FILE');
  return recordHarnessBlock({ state, runState, runId, dag, issue: Number(issue), step, artifact });
}
