// A Dagu worker has no T3. It keeps each notice on its own disk and gives it to
// the authority's `t3-notice` DAG, which sends it. The run ID names the notice,
// so Dagu rejects a repeat.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { dagu, remoteDagu } from './dagu.mjs';
import { atomicWrite, EXIT, KitError, requireThat } from './runtime.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');
const noticeName = /^notice-[0-9a-f]{48}$/;

export const noticeId = parts => `notice-${digest(JSON.stringify(parts)).slice(0, 48)}`;

/** Retry of a run is another attempt. Dagu shows its ID only in the log path. */
export const runAttempt = () => process.env.DAG_RUN_STEP_STDERR_FILE
  ? basename(dirname(process.env.DAG_RUN_STEP_STDERR_FILE)) : '';

export const decodeNotice = value => JSON.parse(gunzipSync(Buffer.from(value, 'base64url')).toString('utf8'));

/** Returns once the authority has the notice, now or from an earlier try. */
export function submitNotice(id, request) {
  // Compressed text needs no quoting and stays below the size limit of one argument.
  const notice = gzipSync(JSON.stringify(request)).toString('base64url');
  let failure;
  try {
    dagu(['enqueue', '--run-id', id, 't3-notice', '--', `ID=${id}`, `NOTICE=${notice}`]);
    return;
  } catch (error) { failure = error; }
  // A repeat is rejected, and a lost reply looks like a failure. Ask which it was.
  let run;
  try { run = JSON.parse(dagu(['status', 't3-notice', '--run-id', id, '--format', 'json'])); } catch { /* Not there. */ }
  if (run?.name === 't3-notice' && run.dagRunId === id) return;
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
  }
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
