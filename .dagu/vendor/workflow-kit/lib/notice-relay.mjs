// A Dagu worker has no T3. It keeps each notice on its own disk and gives it to
// the authority. The worker wire name stays `t3-notice` during rollout; on
// updated authorities it forwards to escalation. The run ID names the notice.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { dagu, remoteDagu } from './dagu.mjs';
import { atomicWrite, checked, EXIT, KitError, requireThat } from './runtime.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');
const noticeName = /^notice-[0-9a-f]{48}$/;

export const noticeId = parts => `notice-${digest(JSON.stringify(parts)).slice(0, 48)}`;

/** Retry of a run is another attempt. Dagu shows its ID only in the log path. */
export const runAttempt = () => process.env.DAG_RUN_STEP_STDERR_FILE
  ? basename(dirname(process.env.DAG_RUN_STEP_STDERR_FILE)) : '';

export const decodeNotice = value => JSON.parse(gunzipSync(Buffer.from(value, 'base64url')).toString('utf8'));

/** Returns once the authority has the notice, now or from an earlier try. */
export function submitNotice(id, request, placement = undefined) {
  // Only the factory (deployed with escalation) supplies placement, even when local.
  // Kits must still work with an authority that only knows the old wire name.
  const target = placement === undefined ? 't3-notice' : 'escalation';
  const params = placement === undefined ? [`ID=${id}`] : ['KIND=notice', `JOB=${id}`];
  // Native dag.enqueue cannot set a stable run ID or override worker placement.
  const notice = gzipSync(JSON.stringify(request)).toString('base64url');
  let failure;
  try {
    dagu(['enqueue', '--run-id', id, ...(placement ?? []), target, '--', ...params, `NOTICE=${notice}`]);
    return;
  } catch (error) { failure = error; }
  // A repeat is rejected, and a lost reply looks like a failure. Ask which it was.
  let run;
  try { run = JSON.parse(dagu(['status', target, '--run-id', id, '--format', 'json'])); } catch { /* Not there. */ }
  if (run?.name === target && run.dagRunId === id) return;
  throw new KitError(EXIT.transient, `the authority did not accept ${id}: ${failure.message}`, { cause: failure });
}

const outbox = () => join(process.env.XDG_STATE_HOME || join(homedir(), '.local/state'), 'a4s/t3-notices');

/** Queue the notice durably; required callers also check that the authority delivered it. */
export function relayNotice(id, request, confirm = false) {
  const dir = outbox();
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${id}.json`);
  if (!existsSync(file)) atomicWrite(file, JSON.stringify({ ...request, host: hostname() }));
  try { send(file); }
  catch (error) {
    if (confirm) throw error;
    console.error(`workflow-kit notify: ${error.message}. The notice stays in ${file} until dispatch collects it`);
  }
  if (confirm) {
    const run = JSON.parse(dagu(['status', 't3-notice', '--run-id', id, '--format', 'json']));
    requireThat(run?.name === 't3-notice' && run.dagRunId === id &&
      (run.statusLabel ?? run.status) === 'succeeded', 'The authority has not confirmed the T3 notice yet', EXIT.transient);
    return run;
  }
}

// Dagu's compact CLI status can omit run outputs. Read the named run's
// published output through the authority API in that case.
export function relayedRecipient(run) {
  if (typeof run.outputValues?.recipient === 'string') return JSON.parse(run.outputValues.recipient);
  const id = run.dagRunId;
  const origin = URL.parse(process.env.A4S_DAGU_URL ?? '');
  requireThat(noticeName.test(id) && origin && ['http:', 'https:'].includes(origin.protocol) &&
    !origin.username && !origin.password && !origin.search && !origin.hash && origin.pathname === '/',
  'Worker T3 receipt lookup needs the authority A4S_DAGU_URL', EXIT.transient);
  const token = process.env.A4S_DAGU_API_TOKEN;
  const output = JSON.parse(checked('curl', ['-qfsS', '--header', '@-',
    new URL(`/api/v1/dag-runs/t3-notice/${id}/outputs`, origin).href], EXIT.transient,
  { input: token ? `Authorization: Bearer ${token}\n` : '', stdio: ['pipe', 'pipe', 'pipe'] }));
  requireThat(output?.metadata?.dagName === 't3-notice' && output.metadata.dagRunId === id &&
    output.metadata.status === 'succeeded' && typeof output.outputs?.recipient === 'string',
  'The authority has not published the T3 recipient receipt yet', EXIT.transient);
  return JSON.parse(output.outputs.recipient);
}

/** Dispatch runs this on each worker. */
export function collectNotices() {
  requireThat(remoteDagu(), 'notify collect needs WORKFLOW_KIT_DAGU_CONTEXT on this worker');
  const dir = outbox();
  if (!existsSync(dir)) return;
  let failed = 0;
  for (const name of readdirSync(dir).filter(name => noticeName.test(name.replace(/\.json$/, '')))) {
    try { send(join(dir, name)); console.error(`workflow-kit notify: the authority has ${name}`); }
    catch (error) { failed++; console.error(`workflow-kit notify: ${error.message}`); }
  }
  requireThat(!failed, `${failed} notices stay on this worker`, EXIT.transient);
}

function send(file) {
  submitNotice(basename(file, '.json'), JSON.parse(readFileSync(file, 'utf8')));
  rmSync(file, { force: true });
}
