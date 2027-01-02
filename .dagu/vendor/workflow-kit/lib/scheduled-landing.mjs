import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { commentOnce, deliveryIssueState, finishPostLand, issueClose } from './delivery.mjs';
import { activePostLand, postLandHold } from './post-land.mjs';
import { remoteDagu } from './dagu.mjs';
import { oid, readJson, writeJson } from './lane.mjs';
import { dagsDirectory } from './lane-registry.mjs';
import { directory, identifier, locked, positive, repoSlug, requireThat } from './runtime.mjs';
import { sameRunSpec, scheduledAuthority, scheduledHistory, scheduledPath, scheduledPending, scheduledQueue,
  scheduledRecordName, scheduledUnavailable } from './scheduled.mjs';
import { acceptScheduledRequest } from './scheduled-request.mjs';
import { registerLandedScheduled } from './setup.mjs';

const approvalPending = 'pending-host-approval';
const failed = new Set(['failed', 'aborted', 'rejected', 'partially_succeeded']);

async function reconcile(record, dags, save) {
  const c = { config: { repo: record.repo, name: record.lane, root: record.root },
    issue: record.issue, runId: record.runId, dag: record.dag, queue: scheduledQueue(dags) };
  const notice = (key, details) => {
    record.notices ??= {};
    if (!record.notices[key]) {
      commentOnce(c, `scheduled-${key}`, `${record.summary}\n\n${details}`);
      record.notices[key] = true;
      save();
    }
  };
  let observations;
  try {
    ({ observations } = await registerLandedScheduled(record, dags, (changes, current, authority, root) => {
      record.authority = authority;
      record.root = c.config.root = root;
      record.files ??= {};
      const selected = new Map();
      for (const { file } of changes) {
        const approval = current.get(file);
        requireThat(approval && approval !== 'operational', `Scheduled declaration for ${file} was removed before verification`);
        const pending = approval === approvalPending;
        const item = record.files[file] ??= {};
        item.pending = pending;
        if (!pending && !item.success) selected.set(file, approval);
      }
      record.initialized = true;
      save();
      return selected;
    }, (file, first) => {
      const item = record.files[file];
      if (item.since === undefined) Object.assign(item, first);
      requireThat(item.digest === first.digest, `Landed specification for ${file} changed before verification`);
      save();
    }));
  } catch (error) {
    console.error(`workflow-kit scheduled landing ${record.repo}#${record.issue}: ${error.message}`);
    return notice('registration', scheduledUnavailable);
  }

  const files = Object.entries(record.files);
  if (files.length) {
    const authority = scheduledAuthority(dags, record.authority);
    notice('pending', `Waiting for a real scheduled run of ${files.map(([file]) => `\`${file}\``).join(', ')} at the Dagu authority. ` +
      'DAGs pending host approval will not be registered until explicitly approved.');
    for (const [file, item] of files) {
      const loaded = observations[file];
      if (!loaded || item.success) continue;
      item.registered = true;
      const rows = await scheduledHistory(authority, file, item.since);
      const due = item.due >= item.since ? item.due : undefined;
      if (loaded.suspended) {
        // Don't report a slot missed during deliberate suspension. After
        // resumption the authority supplies a fresh first expected slot.
        item.due = null;
        delete item.missingSeen;
      } else if (due === undefined) {
        item.due = loaded.next;
      } else if (loaded.next > due && Date.now() > due && !rows.some(row => Date.parse(row.scheduleTime) === due)) {
        // Observe a complete history twice (or a later scheduled slot) before
        // calling the first missing. This avoids the scheduler/history write race.
        if (item.missingSeen === due || rows.some(row => Date.parse(row.scheduleTime) > due)) {
          notice(`missed-${file}`, `The authority did not record the first expected scheduled run of \`${file}\` at ` +
            `${new Date(due).toISOString()}. The issue remains open pending a successful scheduled run.`);
        }
        item.missingSeen = due;
      }
      for (const row of rows) {
        if (!await sameRunSpec(authority, file, row.dagRunId, item.digest)) continue;
        if (failed.has(row.statusLabel)) {
          notice(`failed-${file}`, `Scheduled run \`${row.dagRunId}\` of \`${file}\` did not succeed (${row.statusLabel}). ` +
            'The issue remains open pending a successful scheduled run.');
        } else if (row.statusLabel === 'succeeded') {
          item.success = { runId: row.dagRunId, slot: row.scheduleTime };
          break;
        } else {
          break; // The first real run is still active or awaiting a decision.
        }
      }
      save();
    }
  }
  if (files.some(([, item]) => item.pending || !item.success)) return;
  const summary = files.length ? `${record.summary}\n\nSuccessful authority-scheduled runs:\n` +
    files.map(([file, item]) => `- \`${file}\`: \`${item.success.runId}\` (${item.success.slot})`).join('\n') : record.summary;
  if (record.setup) finishPostLand(c, { commit: record.commit, setup: record.setup, summary, kind: 'delivered' });
  else {
    const hold = postLandHold(c);
    if (hold?.commit === record.commit && activePostLand(c, hold)) finishPostLand(c);
    else {
      if (record.issueBodyDigest === undefined) {
        // Older handoffs did not carry the prepared body fingerprint.
        commentOnce(c, 'delivered', summary);
        issueClose(c);
      } else {
        const state = deliveryIssueState(c, summary, record.issueBodyDigest, record.bodyChanged, () => {
          record.bodyChanged = true;
          save();
        });
        if (state) {
          issueClose(c, state);
          commentOnce(c, 'delivered', summary);
        }
      }
    }
  }
  record.done = true;
  save();
}

// Run on the existing authority-local dispatch worker, not a lane's worker.
// Per-issue journals survive restarts, and one bad registration doesn't stop others.
export async function scheduledLanding(args) {
  const dags = dagsDirectory();
  if (args.length === 3 && args[0] === 'accept') return acceptScheduledRequest(args[1], args[2], dags);
  requireThat(!args.length, 'Usage: workflow-kit scheduled-landing [accept PAYLOAD RUN_ID]');
  if (remoteDagu()) return;
  const queue = scheduledQueue(dags);
  if (!directory(queue, { missing: true })) return;
  for (const name of readdirSync(queue).filter(name => scheduledRecordName.test(name))) {
    const path = join(queue, name);
    try {
      await locked(`${path}.lock`, async () => {
        const record = readJson(path);
        if (!scheduledPending(record)) return;
        requireThat(repoSlug.test(record.repo) && positive.test(record.issue) && oid.test(record.commit) &&
          identifier.test(record.runId) && identifier.test(record.dag) && path === scheduledPath(record.repo, record.issue, queue),
        'Invalid scheduled landing record');
        await reconcile(record, dags, () => writeJson(path, record));
      });
    } catch (error) {
      console.error(`workflow-kit scheduled landing observer: ${error.message}`);
    }
  }
}
