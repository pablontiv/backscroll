import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual as equal, stripVTControlCharacters } from 'node:util';
import { simulatorProof, staleSimulatorChecks } from './xcode-cloud-ci.mjs';
import { EXIT, KitError, positive, requireThat, text } from './runtime.mjs';
import { context, emit, json, oid, readJson, writeJson } from './lane.mjs';
import { gitEnv, withRun } from './delivery.mjs';
import { emitProgress } from './progress.mjs';
import { cliCorrection } from './experiment-repair.mjs';

const pending = ['EXPECTED', 'PENDING', 'QUEUED', 'IN_PROGRESS', 'REQUESTED', 'WAITING'];
const failed = ['ACTION_REQUIRED', 'CANCELLED', 'FAILURE', 'NEUTRAL', 'SKIPPED', 'STALE', 'STARTUP_FAILURE', 'TIMED_OUT'];
const valid = (condition, message) => requireThat(condition, message, EXIT.transient);

export function checkRollup(rollup, required, acceptSkipped = false, statusContexts = []) {
  valid(Array.isArray(rollup), 'Missing PR check rollup');
  const checks = rollup.map(entry => {
    if (entry?.__typename === 'StatusContext') {
      valid(text(entry.context) && ['SUCCESS', 'EXPECTED', 'PENDING', 'ERROR', 'FAILURE'].includes(entry.state), 'Malformed commit status');
      return { name: entry.context, result: entry.state === 'SUCCESS' ? 'pass' : pending.includes(entry.state) ? 'wait' : 'reject', entry };
    }
    valid(entry?.__typename === 'CheckRun' && text(entry.name) && (entry.status === 'COMPLETED' || pending.includes(entry.status)), 'Malformed check run');
    if (entry.status !== 'COMPLETED') {
      valid(!entry.conclusion, 'Nonterminal check has a conclusion');
      return { name: entry.name, result: 'wait', entry };
    }
    const pass = entry.conclusion === 'SUCCESS' || (acceptSkipped && !required.some(check => check.name === entry.name) && ['SKIPPED', 'NEUTRAL'].includes(entry.conclusion));
    valid(pass || failed.includes(entry.conclusion), 'Unknown check conclusion');
    return { name: entry.name, result: pass ? 'pass' : 'reject', entry };
  });
  return {
    missing: required.filter(({ name }) => !checks.some(check => check.name === name &&
      (!statusContexts.includes(name) || check.entry.__typename === 'StatusContext'))),
    failures: checks.filter(check => check.result === 'reject').map(check => check.entry),
    ready: checks.length > 0 && checks.every(check => check.result === 'pass'),
  };
}

export function requiredChecks(classic, rules, extra) {
  const required = new Map();
  const workflows = [];
  function add(name, app) {
    valid(text(name) && (app == null || Number.isSafeInteger(app)) && !(app < -1), 'Malformed protected check');
    const id = app > 0 ? app : null;
    required.set(JSON.stringify([name, id]), { name, app: id });
  }
  if (classic !== null) {
    valid(Array.isArray(classic?.contexts) && Array.isArray(classic.checks), 'Malformed classic branch protection');
    for (const check of classic.checks) add(check?.context, check?.app_id);
    for (const name of classic.contexts) if (!classic.checks.some(check => check.context === name)) add(name, null);
  }
  valid(Array.isArray(rules), 'Missing effective branch rules');
  for (const rule of rules) {
    valid(text(rule?.type), 'Malformed effective branch rule');
    if (rule.type === 'required_status_checks') {
      const p = rule.parameters;
      valid(Array.isArray(p?.required_status_checks), 'Malformed ruleset status checks');
      for (const check of p.required_status_checks) add(check?.context, check?.integration_id);
    }
    if (rule.type === 'workflows') {
      const entries = rule.parameters?.workflows;
      valid(Array.isArray(entries) && entries.length > 0, 'Missing required ruleset workflows');
      for (const workflow of entries) {
        valid(Number.isSafeInteger(workflow?.repository_id) && workflow.repository_id > 0 && /^\.github\/workflows\/[^/]+\.ya?ml$/.test(workflow.path), 'Malformed ruleset workflow');
        workflows.push(`repositories/${workflow.repository_id}/actions/workflows/${encodeURIComponent(workflow.path.split('/').at(-1))}`);
      }
    }
  }
  for (const name of extra) if (![...required.values()].some(check => check.name === name)) add(name, null);
  return { required: [...required.values()], workflows };
}

/** Read remote base independently of the local tracking ref. */
export function assertBase(remote, base, expected) {
  const [sha, ref, ...extra] = remote.trimEnd().split('\t');
  valid(oid.test(sha) && ref === `refs/heads/${base}` && !extra.length, 'Could not resolve the remote base');
  requireThat(sha === expected, `base_moved: origin/${base} changed; revalidate the candidate`, EXIT.baseMoved);
}

const realIO = {
  now: () => Number(process.hrtime.bigint() / 1000000n),
  sleep: ms => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); },
  command: (program, args, options) => spawnSync(program, args, options),
};

function checkUrl(value) {
  if (typeof value !== 'string' || value.length > 2048) return;
  const url = URL.parse(value);
  if (url?.protocol !== 'https:' || url.username || url.password) return;
  // Provider URLs are evidence, not network destinations for the worker.
  url.search = '';
  return url;
}

const buildkitePath = /^\/([a-z0-9_-]+)\/([a-z0-9_-]+)\/builds\/([1-9][0-9]*)\/?$/i;
const buildkiteJobId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function cleanBuildkiteLog(value) {
  // Buildkite uses APC records (ESC _ ... BEL) for timestamps. Node's
  // VT stripper handles colors/CSI, but does not consume these records.
  return stripVTControlCharacters(value.replace(/(?:\x1b[P_X^]|[\x90\x98\x9e\x9f])[^\x07\x1b\x90\x98\x9c-\x9f]*(?:\x07|\x1b\\|\x9c)/g, ''))
    .replace(/\r+(?=\n)/g, '').replace(/\r/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');
}

function buildkiteLink(url) {
  const path = url?.origin === 'https://buildkite.com' && buildkitePath.exec(url.pathname);
  const job = url?.hash.slice(1);
  if (!path || (job && !buildkiteJobId.test(job))) return;
  const [, org, pipeline, number] = path;
  return { path: `/${org}/${pipeline}/builds/${number}`, endpoint: `${org}/pipelines/${pipeline}/builds/${number}`, number, job };
}

const checkBuildkite = entry => buildkiteLink(checkUrl(entry.detailsUrl ?? entry.targetUrl));
const buildkiteToken = token => token && !/[\x00-\x20\x7f]/.test(token);
const currentBuildkiteJob = job => !job.retried && !job.retried_in_job_id;
const failedBuildkiteJob = job => ['failed', 'timed_out'].includes(job.state);
const pendingBuildkiteJob = job => ['pending', 'waiting', 'blocked', 'unblocked', 'scheduled', 'assigned', 'accepted', 'running',
  'timing_out', 'canceling', 'limited'].includes(job.state);

function buildkiteJson(endpoint, token, command, method = 'GET') {
  const result = command('curl', ['--disable', '--silent', ...(method === 'GET' ? [] : ['--request', method]),
    '--header', '@-', '--write-out', '\n%{http_code}',
    `https://api.buildkite.com/v2/organizations/${endpoint}`], {
    input: `Authorization: Bearer ${token}\n`, stdio: ['pipe', 'pipe', 'ignore'], maxBuffer: 16 * 1024 * 1024,
  });
  if (!result || result.status !== 0 || result.error) return { reason: 'Buildkite API unavailable' };
  const { stdout } = result;
  if (typeof stdout !== 'string') return { reason: 'malformed Buildkite API response' };
  const split = stdout.lastIndexOf('\n');
  const status = stdout.slice(split + 1);
  if (split < 0 || !/^[1-5][0-9]{2}$/.test(status)) return { reason: 'malformed Buildkite API response' };
  if (status !== '200') return { status, reason: `Buildkite API returned HTTP ${status}` };
  try { return { data: JSON.parse(stdout.slice(0, split)) }; }
  catch { return { reason: 'malformed Buildkite API response' }; }
}

function fetchBuildkite(link, candidate, token, command) {
  // By default Buildkite omits retried jobs, and with them the
  // retried_in_job_id receipt. Readers must use currentBuildkiteJob to skip them.
  const { data: build, reason } = buildkiteJson(`${link.endpoint}?include_retried_jobs=true`, token, command);
  if (reason) return { reason };
  if (String(build?.number) !== link.number || !oid.test(build?.commit) || !Array.isArray(build?.jobs) ||
      !build.jobs.every(job => typeof job?.state === 'string')) return { reason: 'malformed Buildkite build response' };
  if (build.commit !== candidate) return { reason: 'linked Buildkite build does not match the candidate' };
  return { build };
}

// The adjacent, terminal bootstrap messages identify the agent's failure
// before checkout. An exit code, a bare Git error, or a script failure is
// not sufficient evidence for a remote write.
function credentialLockFailure(job, log) {
  return job.state === 'failed' && job.exit_status === 255 &&
    !/^(?:---|\+\+\+) (?:Preparing working directory|Checking out (?:the repository|code)|Running (?:commands?|(?:the |\S+ )?command hooks?))\b/im.test(log) &&
    /(?:^|\n)error: could not lock config file (?:[^\n]+\/)?\.gitconfig: File exists\n(?:🚨 )?Error: Error configuring git credential helper: enabling git credential\.useHttpPath: exit status 255(?:\n\^\^\^ \+\+\+)?$/.test(log.trimEnd());
}

function diagnoseBuildkite(url, candidate, token, command, log, budget, evidence) {
  const redact = value => token ? value.replaceAll(token, '[redacted]') : value;
  const unavailable = (reason, job = '') => {
    log(`No Buildkite excerpt was fetched${job}: ${reason}.\n`);
    return budget;
  };
  log(`Buildkite check: ${redact(url.href)}\n`);
  const link = buildkiteLink(url);
  if (!link) return unavailable('unrecognized build or job link');
  if (!token) return unavailable('BUILDKITE_API_TOKEN is not set');
  if (!buildkiteToken(token)) return unavailable('BUILDKITE_API_TOKEN is invalid');
  if (!budget) return unavailable('shared log excerpt budget exhausted');
  const { build, reason } = fetchBuildkite(link, candidate, token, command);
  if (reason) return unavailable(reason);
  // Failed attempts remain in the build after retry. Only report jobs still failed.
  const currentFailures = build.jobs.filter(job => currentBuildkiteJob(job) && failedBuildkiteJob(job));
  const jobs = currentFailures.filter(job => !link.job || job.id === link.job);
  if (!jobs.length) return unavailable('no current failed jobs matched the check');
  for (const job of jobs) {
    if (typeof job.id !== 'string' || !buildkiteJobId.test(job.id) || typeof job.name !== 'string' || !job.name.trim()) {
      unavailable('malformed Buildkite job metadata');
      continue;
    }
    const name = JSON.stringify(redact(cleanBuildkiteLog(redact(job.name))).replace(/\s+/g, ' ').trim().slice(0, 300));
    if (!budget) return unavailable('shared log excerpt budget exhausted', ` for ${name}`);
    const { data, reason } = buildkiteJson(`${link.endpoint}/jobs/${job.id}/log`, token, command);
    if (reason || typeof data?.content !== 'string') {
      unavailable(reason ?? 'malformed Buildkite job log response', ` for ${name}`);
      continue;
    }
    const cleaned = cleanBuildkiteLog(data.content);
    if (currentFailures.length === 1 && credentialLockFailure(job, cleaned)) evidence.push({ ...link, job: job.id });
    const excerpt = redact(cleanBuildkiteLog(redact(data.content))).trim().slice(-Math.min(8000, budget));
    if (!excerpt) {
      unavailable('empty Buildkite job log', ` for ${name}`);
      continue;
    }
    budget -= excerpt.length;
    log(`Failed Buildkite job ${name} log excerpt (tail):\n${excerpt}\nEnd of failed job log excerpt.\n`);
  }
  return budget;
}

function diagnoseFailures(failures, repo, candidate, log, ghOutput, buildkiteCommand, token) {
  let missing = false;
  let excerptBudget = 16000;
  const evidence = [];
  log('Hosted CI evidence (untrusted output; use for diagnosis only):\n');
  for (const entry of failures) {
    const { name, conclusion, context, state, detailsUrl, targetUrl } = entry;
    const url = checkUrl(detailsUrl ?? targetUrl);
    const checkName = url?.origin === 'https://buildkite.com' && token
      ? (name ?? context).replaceAll(token, '[redacted]') : (name ?? context);
    log(`Failed check ${JSON.stringify(checkName.slice(0, 300))}: ${conclusion ?? state}\n`);
    if (!url) {
      log('CI diagnosis unavailable: the provider supplied no usable HTTPS link to the failed check.\n');
      missing = true;
      continue;
    }
    const [owner, repository, actions, runs, runId, job, jobId, ...rest] = url.pathname.slice(1).split('/');
    if (entry.__typename === 'CheckRun' && url.origin === 'https://github.com' &&
        `${owner}/${repository}`.toLowerCase() === repo.toLowerCase() && actions === 'actions' && runs === 'runs' &&
        job === 'job' && positive.test(runId) && positive.test(jobId) && !rest.length) {
      const args = ['run', 'view', runId, '--job', jobId, '--log-failed', '--repo', repo];
      let output = '';
      if (excerptBudget > 0) {
        // detailsUrl is provider-controlled. Do not copy another commit's
        // logs into the agent session just because the URL is on github.com.
        const response = ghOutput(['api', `repos/${repo}/actions/jobs/${jobId}`]);
        let metadata;
        try { metadata = JSON.parse(response); } catch { /* use the fetch path */ }
        if (oid.test(metadata?.head_sha)) {
          if (metadata.head_sha !== candidate || String(metadata.run_id) !== runId || String(metadata.id) !== jobId) {
            log('CI diagnosis unavailable: the linked Actions job does not match the candidate and run.\n');
            missing = true;
            continue;
          }
          output = ghOutput(args);
        }
      }
      if (output.trim()) {
        const excerpt = output.trim().slice(-Math.min(8000, excerptBudget));
        excerptBudget -= excerpt.length;
        log(`Failed job log excerpt (tail):\n${excerpt}\nEnd of failed job log excerpt.\n`);
      } else log(`CI log excerpt unavailable. Verify the job is for ${candidate}, then run from an authorized checkout or host: gh ${args.join(' ')}\n`);
      log(`GitHub Actions job: ${url.href}\n`);
    } else if (url.origin === 'https://buildkite.com') {
      excerptBudget = diagnoseBuildkite(url, candidate, token, buildkiteCommand, log, excerptBudget, evidence);
    } else {
      log(`Provider log fetch path: open ${url.href}, then open the failed job or step log.\n`);
    }
  }
  log('If provider access is unavailable, ask an authorized operator for the failing step excerpt; do not guess or request credentials.\n');
  requireThat(!missing, 'CI diagnosis unavailable: failed hosted check has no usable log fetch path', EXIT.unavailable);
  return failures.length === 1 ? evidence[0] : undefined;
}

export class RepeatedBuildkiteFailure extends KitError {
  constructor() {
    super(EXIT.reject, 'Buildkite replacement repeated the pre-checkout Git credential configuration lock; no implementation attempt charged.');
  }
}

function buildkiteRecovery(c, candidate, pr, token, command, log) {
  const file = join(c.runState, `buildkite-retry-${candidate}.json`);
  const saved = readJson(file);
  let retry = saved?.candidate === candidate && saved.repo === c.config.repo && saved.pr === pr ? saved : undefined;
  if (retry) valid(buildkitePath.test(retry.path) && buildkiteJobId.test(retry.job) &&
    (!retry.replacement || buildkiteJobId.test(retry.replacement)), 'Invalid Buildkite retry journal');
  const save = () => writeJson(file, retry);
  const covers = (failures, endpoint, ...jobs) => failures.every(entry => {
    const link = checkBuildkite(entry);
    return link?.endpoint === endpoint && (!link.job || jobs.includes(link.job));
  });
  return {
    start(evidence, failures, verify) {
      if (retry || !evidence || !covers(failures, evidence.endpoint, evidence.job)) return false;
      verify();
      const { endpoint, job } = evidence;
      // Record intent first. Even if the request or process dies after the
      // provider commits it, the old job's retried_in_job_id is our receipt.
      retry = { repo: c.config.repo, pr, candidate, path: evidence.path, job };
      save();
      log(`Buildkite: retrying only job ${job} in build ${evidence.number} (pre-checkout Git credential configuration lock).\n`);
      const { data, status, reason } = buildkiteJson(`${endpoint}/jobs/${job}/retry`, token, command, 'PUT');
      if (data?.id !== job && buildkiteJobId.test(data?.id)) retry.replacement = data.id;
      if (['401', '403'].includes(status)) retry.denied = status;
      save();
      if (retry.replacement) log(`Buildkite: accepted replacement job ${retry.replacement} for ${job}.\n`);
      else log(`Buildkite job retry has no confirmed receipt${reason ? ` (${reason})` : ''}; checking the original job.\n`);
      return true;
    },
    pending(failures) {
      if (!retry) return false;
      const link = buildkiteLink(new URL(retry.path, 'https://buildkite.com'));
      // Don't mask failures on an unrelated check or build. Before we read
      // the provider receipt, the new job URL may already be in the rollup.
      if (failures.some(entry => checkBuildkite(entry)?.endpoint !== link.endpoint)) return false;
      valid(buildkiteToken(token), 'Buildkite API token unavailable while reconciling job retry');
      const { build, reason } = fetchBuildkite(link, candidate, token, command);
      valid(build, `Cannot reconcile Buildkite job retry: ${reason}`);
      const original = build.jobs.find(job => job.id === retry.job);
      valid(original, 'Buildkite retry source job is missing');
      const id = original.retried_in_job_id;
      if (id) {
        valid(buildkiteJobId.test(id) && id !== original.id && (!retry.replacement || retry.replacement === id),
          'Buildkite retry receipt does not match the source job');
        if (!retry.replacement) {
          retry.replacement = id;
          save();
          log(`Buildkite: reconciled replacement job ${id} for ${original.id}.\n`);
        }
      }
      if (!covers(failures, link.endpoint, retry.job, retry.replacement)) return false;
      const replacement = retry.replacement && build.jobs.find(job => job.id === retry.replacement);
      if (!replacement && retry.denied && !retry.replacement) {
        throw new KitError(EXIT.unavailable, `Buildkite job retry denied (HTTP ${retry.denied}); verify write_builds access.`);
      }
      if (!replacement) return true;
      if (currentBuildkiteJob(replacement) && replacement.state === 'failed' && replacement.exit_status === 255) {
        const { data, reason } = buildkiteJson(`${link.endpoint}/jobs/${replacement.id}/log`, token, command);
        valid(typeof data?.content === 'string', `Cannot diagnose Buildkite replacement: ${reason ?? 'malformed job log'}`);
        if (credentialLockFailure(replacement, cleanBuildkiteLog(data.content))) {
          log(`Buildkite: replacement job ${replacement.id} in build ${link.number} hit the same pre-checkout Git credential configuration lock.\n`);
          throw new RepeatedBuildkiteFailure();
        }
      }
      if (pendingBuildkiteJob(replacement)) return true;
      if (replacement.state !== 'passed' || build.jobs.some(job => currentBuildkiteJob(job) && failedBuildkiteJob(job))) {
        // A terminal failure that isn't the same infrastructure fault uses
        // the ordinary rejection path once GitHub reports it.
        return failures.length === 0;
      }
      // Even a passing replacement cannot override a stale red GitHub rollup.
      return failures.length > 0;
    },
  };
}

function prSession(c, candidate, base, log, io, clock) {
  const config = c.config;
  const branch = config.branchCI ? `${c.branch}-${candidate}` : c.branch;
  requireThat(oid.test(candidate) && oid.test(base), 'Expected validated candidate and base commits');
  const env = { ...gitEnv(), GH_PROMPT_DISABLED: '1' };
  function command(program, args, { cwd = c.path, allowFailure = false } = {}) {
    // The existing CI deadlines apply to waits, not draft publication.
    clock?.checkTime();
    const remaining = clock && Math.max(1, Math.ceil(clock.deadline() - io.now()));
    const invocation = clock ? ['--signal=KILL', `${remaining / 1000}s`, program, ...args] : args;
    const result = io.command(clock ? 'timeout' : program, invocation, {
      cwd, env: { ...env, GIT_CEILING_DIRECTORIES: cwd === c.runState ? dirname(c.runState) : process.env.GIT_CEILING_DIRECTORIES },
      stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
    });
    clock?.checkTime();
    if (clock && ([124, 137].includes(result.status) || result.signal === 'SIGKILL')) throw new KitError(EXIT.deadline, 'CI command deadline expired');
    requireThat(!result.error && !result.signal && ![125, 126, 127].includes(result.status), `Could not run ${program}`, EXIT.unavailable);
    if (!allowFailure && result.status !== 0) {
      log(result.stderr);
      throw new KitError(EXIT.transient, `${program} ${args[0]} failed (${result.status})`);
    }
    return result;
  }
  const git = (args, opts) => command('git', ['-c', 'core.hooksPath=/dev/null', ...args], opts).stdout;
  const gh = (args, opts) => command('gh', args, opts);
  const ghJson = args => json(gh(args).stdout);
  const prArgs = (operation, ...args) => ['pr', operation, ...args, '--repo', config.repo];
  const currentBase = () => assertBase(git(['ls-remote', '--exit-code', 'origin', `refs/heads/${config.base}`], undefined), config.base, base);
  const headRef = `refs/heads/${branch}`;
  const prFile = join(c.runState, 'pr-ci.json');
  const journal = readJson(prFile) ?? {};
  const saved = !config.branchCI || journal.branch === branch ? journal : {};
  const persist = data => writeJson(prFile, config.branchCI ? { ...data, branch } : data);
  let pr = saved.pr;
  valid(!pr || positive.test(pr), 'Invalid persisted PR number');
  const prFields = 'state,isDraft,isCrossRepository,baseRefName,headRefName,headRefOid,mergeCommit';
  const view = (checks = false, exception = false) => checks
    ? ghJson(prArgs('view', String(pr), '--json', `${prFields},mergeStateStatus,statusCheckRollup${exception ? ',number,mergeable,reviewDecision,autoMergeRequest' : ''}`))
    : ghJson(prArgs('view', String(pr), '--json', prFields));
  function identity(snapshot, head) {
    valid(snapshot?.isCrossRepository === false && snapshot.baseRefName === config.base && snapshot.headRefName === branch &&
      oid.test(snapshot.headRefOid) && (!head || snapshot.headRefOid === head), 'PR does not point at the validated branch and head');
  }
  function open(snapshot) {
    requireThat(snapshot.state !== 'CLOSED', 'Delivery PR is CLOSED', EXIT.unavailable);
    valid(snapshot.state === 'OPEN', 'Unexpected PR state');
  }
  function mergeable(snapshot) {
    requireThat(!['DIRTY', 'CONFLICTING'].includes(snapshot.mergeStateStatus), `Delivery PR is ${snapshot.mergeStateStatus}`, EXIT.reject);
    valid(['CLEAN', 'BLOCKED', 'UNKNOWN', 'UNSTABLE', 'HAS_HOOKS', 'BEHIND', 'DRAFT'].includes(snapshot.mergeStateStatus), 'Unknown PR merge state');
  }
  function confirmed(snapshot) {
    identity(snapshot, candidate);
    valid(snapshot.state === 'MERGED' && oid.test(snapshot.mergeCommit?.oid), 'GitHub did not confirm the squash merge and commit');
    return snapshot.mergeCommit.oid;
  }
  function findPR(headBranch = branch) {
    const matches = ghJson(prArgs('list', '--head', headBranch, '--base', config.base, '--state', 'all', '--json', 'number,isCrossRepository'));
    valid(Array.isArray(matches) && matches.every(item => Number.isSafeInteger(item?.number) && item.number > 0 && typeof item.isCrossRepository === 'boolean'), 'Malformed PR search result');
    const ours = matches.filter(item => !item.isCrossRepository);
    valid(ours.length <= 1, 'Ambiguous delivery PR');
    return ours[0]?.number;
  }
  function setDraft(draft, expectedHead) {
    const result = gh(prArgs('ready', String(pr), ...(draft ? ['--undo'] : [])), { cwd: c.runState, allowFailure: true });
    if (result.status !== 0) log(result.stderr);
    const snapshot = view(!draft);
    identity(snapshot, expectedHead);
    open(snapshot);
    valid(snapshot.isDraft === draft, `Could not confirm the PR is ${draft ? 'a draft' : 'ready'}`);
    return snapshot;
  }
  function validateCheckout() {
    requireThat(git(['rev-parse', 'HEAD']).trim() === candidate && git(['branch', '--show-current']).trim() === c.branch &&
      !git(['status', '--porcelain', '-z']), 'Checkout changed after validation', EXIT.reject);
  }
  function prepare(draft) {
    if (!draft) validateCheckout();
    pr ??= findPR();
    if (pr) {
      const snapshot = view(!draft);
      identity(snapshot);
      if (snapshot.state === 'MERGED') return confirmed(snapshot);
      open(snapshot);
      valid([saved.head, saved.pushing, candidate].includes(snapshot.headRefOid), 'PR head changed outside this run');
      valid(typeof snapshot.isDraft === 'boolean', 'Missing PR draft state');
      // A prior approved head may have been marked ready before a base move.
      // Return its PR to draft before updating it with an unapproved head.
      if (draft && !snapshot.isDraft) setDraft(true, snapshot.headRefOid);
      if (!draft) {
        // Record a PR found after an interrupted create before base movement
        // can send the run to revalidation and retire this branch's PR.
        if (config.branchCI) {
          identity(snapshot, candidate);
          persist({ pr, head: candidate });
        }
        currentBase();
        // The previous head may be DIRTY precisely because it is being corrected.
        if (snapshot.headRefOid === candidate) mergeable(snapshot);
      }
    } else if (!draft) currentBase();
    git(['merge-base', '--is-ancestor', base, candidate]);
  }
  function remoteHead() {
    const remote = git(['ls-remote', 'origin', headRef]).trimEnd();
    const head = remote ? remote.split('\t')[0] : '';
    valid(!remote || (oid.test(head) && remote === `${head}\t${headRef}`), 'Malformed remote head');
    return head;
  }
  function publishHead() {
    // Journal the intended push before it runs; recover an ambiguous response
    // only when the remote branch already points at the identical candidate.
    const head = remoteHead();
    valid(head === (saved.head ?? '') || (head === saved.pushing && head === candidate), 'Remote delivery branch changed outside this run');
    if (head !== candidate) {
      persist({ ...saved, pr, pushing: candidate });
      git(['push', `--force-with-lease=${headRef}:${head}`, 'origin', `${candidate}:${headRef}`]);
    }
    persist({ pr, head: candidate });
  }
  function verifyPublished() {
    valid(saved.head === candidate && remoteHead() === candidate, 'Branch no longer points at the validated candidate');
  }
  function prepareBranch() {
    validateCheckout();
    currentBase();
    git(['merge-base', '--is-ancestor', base, candidate]);
    if (journal.branch && journal.branch !== branch && journal.pr) {
      // A base move after PR creation leaves an approved, now obsolete PR.
      // Close it without ever updating its head to an unapproved candidate.
      const oldPR = String(journal.pr);
      valid(positive.test(oldPR) && oid.test(journal.head) && journal.branch === `${c.branch}-${journal.head}`, 'Invalid previous branch CI journal');
      const oldView = () => {
        const snapshot = ghJson(prArgs('view', oldPR, '--json', prFields));
        valid(snapshot.isCrossRepository === false && snapshot.baseRefName === config.base &&
          snapshot.headRefName === journal.branch && snapshot.headRefOid === journal.head, 'Previous delivery PR changed outside this run');
        return snapshot.state;
      };
      const state = oldView();
      valid(['OPEN', 'CLOSED'].includes(state), 'Unexpected previous delivery PR state');
      if (state === 'OPEN') {
        const result = gh(prArgs('close', oldPR), { allowFailure: true });
        if (result.status !== 0) log(result.stderr);
        valid(oldView() === 'CLOSED', 'Could not confirm obsolete delivery PR closed');
      }
    }
  }
  function publish(draft) {
    if (config.branchCI) {
      currentBase();
      verifyPublished();
    } else publishHead();
    if (!pr) {
      const result = gh(prArgs('create', '--base', config.base, '--head', branch, ...(draft ? ['--draft'] : []),
        '--title', cliCorrection(c) ? `CLI correction for experiment #${c.issue}` : `Delivery for issue #${c.issue}`,
        '--body', cliCorrection(c) ? `Code-only correction for the reviewed FAIL on ${config.repo}#${c.issue}. The issue remains open for a fresh experiment.` :
          `Implements ${config.repo}#${c.issue} via ${config.name} delivery.`), { allowFailure: true });
      if (result.status !== 0) log(result.stderr);
      pr = findPR();
      valid(pr, 'Could not confirm a delivery PR');
      persist({ pr, head: candidate });
    }
    if (draft || config.branchCI) {
      const snapshot = view();
      identity(snapshot, candidate);
      open(snapshot);
      valid(snapshot.isDraft === draft, 'Unexpected delivery PR draft state');
      if (config.branchCI) persist({ pr, head: candidate });
    }
    log(`PR https://github.com/${config.repo}/pull/${pr} at ${candidate}\n`);
    return pr;
  }
  return { prepare, prepareBranch, publish, publishHead, view, identity, open, mergeable, confirmed, setDraft, currentBase, env, gh, ghJson, prArgs };
}

// Start hosted CI without reading checks or starting either CI wait budget.
export function startCI(c, candidate, base, log, io = realIO) {
  const session = prSession(c, candidate, base, log, io);
  if (!session.prepare(true)) session.publish(true);
}

// Each phase has its own persisted budget; time spent in QA is not CI wait time.
export function waitForBranchCI(c, candidate, base, log, io = realIO) {
  requireThat(c.config.branchCI, 'Branch CI requires CI_BEFORE_QA=true');
  return runCI(c, candidate, base, log, io, true);
}

export function land(c, candidate, base, log, io = realIO, evidence = undefined, approvedAttempt = undefined) {
  return runCI(c, candidate, base, log, io, false, evidence, approvedAttempt);
}

function runCI(c, candidate, base, log, io, branchOnly, evidence, approvedAttempt = undefined) {
  const config = c.config;
  const branchBudget = join(c.runState, 'branch-ci-budget.json');
  const budgetFile = branchOnly ? branchBudget : join(c.runState, 'pr-ci-budget.json');
  const priorBudget = readJson(budgetFile);
  const budget = priorBudget?.candidate === candidate && priorBudget?.base === base && !(branchOnly && priorBudget.passed)
    ? priorBudget : { candidate, base, start: io.now() };
  const overall = budget.start + config.waitMs;
  writeJson(budgetFile, budget);
  let registration = budget.registration === undefined ? Infinity : budget.registration + config.registrationMs;
  let registered = budget.registered === true;
  const started = () => registered ? overall : Math.min(overall, registration);
  const checkTime = () => {
    if (io.now() < budget.start || io.now() >= started()) throw new KitError(EXIT.deadline,
      !registered && registration < overall ? 'CI registration deadline expired' : 'CI wait deadline expired');
  };
  const { prepare, prepareBranch, publish, publishHead, view, identity, open, mergeable, confirmed, setDraft, currentBase, env, gh, ghJson, prArgs } =
    prSession(c, candidate, base, log, io, { checkTime, deadline: started });
  if (branchOnly) prepareBranch();
  else {
    if (config.branchCI) {
      const approvedBuild = readJson(branchBudget);
      valid(approvedBuild?.candidate === candidate && approvedBuild.base === base && approvedBuild.passed === true,
        'Missing passing pre-QA branch CI for this candidate and base');
    }
    const commit = prepare(false);
    if (commit) return commit;
  }
  const endpoints = `repos/${config.repo}`;
  const branchEndpoint = `${endpoints}/branches/${encodeURIComponent(config.base)}`;
  function readPolicy() {
    const classicResponse = gh(['api', `${branchEndpoint}/protection/required_status_checks`], { allowFailure: true });
    const noClassic = classicResponse.status !== 0 && /\(HTTP 404\)/.test(classicResponse.stderr);
    valid(classicResponse.status === 0 || noClassic, 'Could not read classic branch protection');
    const pages = ghJson(['api', '--paginate', '--slurp', `${endpoints}/rules/branches/${encodeURIComponent(config.base)}?per_page=100`]);
    valid(Array.isArray(pages) && pages.length > 0 && pages.every(Array.isArray), 'Invalid branch rules response');
    return { classic: noClassic ? null : json(classicResponse.stdout), rules: pages.flat() };
  }
  const initialPolicy = readPolicy();
  requireThat(!initialPolicy.rules.some(rule => rule?.type === 'merge_queue'), 'Default delivery requires direct merge, not a merge queue', EXIT.unavailable);
  const policy = requiredChecks(initialPolicy.classic, initialPolicy.rules, config.extra);
  requireThat(!config.branchCI || config.extra.length > 0, 'Branch CI requires explicit EXTRA_REQUIRED_CHECKS or REQUIRED_STATUS_CONTEXTS', EXIT.unavailable);
  const workflows = new Set([...policy.workflows, ...config.workflows.map(name => `${endpoints}/actions/workflows/${encodeURIComponent(name)}`)]);
  function activeWorkflows() {
    return [...workflows].map(endpoint => {
      const workflow = ghJson(['api', endpoint]);
      if (/^disabled_/.test(workflow?.state)) throw new KitError(EXIT.unavailable, `Required Actions workflow is disabled: ${endpoint}`);
      valid(workflow?.state === 'active', 'Could not establish required Actions workflow state');
      return { id: workflow.id, path: workflow.path, state: workflow.state };
    });
  }
  const exact = `${endpoints}/commits/${candidate}`;
  const checkRuns = (all = false) => {
    const pages = ghJson(['api', '--paginate', '--slurp', `${exact}/check-runs?filter=${all ? 'all' : 'latest'}&per_page=100`]);
    valid(Array.isArray(pages) && pages.length > 0 && pages.every(page => Array.isArray(page?.check_runs)), 'Malformed app check-run response');
    const checks = pages.flatMap(page => page.check_runs);
    if (all) {
      valid(pages.every(page => page.total_count === checks.length) && checks.every(check => check && text(check.name)),
        'Incomplete exact-commit check runs');
      return checks;
    }
    if (config.branchCI) valid(checks.every(check => oid.test(check?.head_sha)), 'Malformed check run head SHA');
    return checks.filter(check => check?.head_sha === candidate);
  };
  function commitStatuses(complete = false) {
    const pages = ghJson(['api', '--paginate', '--slurp', `${exact}/status?per_page=100`]);
    valid(Array.isArray(pages) && pages.length > 0 && pages.every(page => page?.sha === candidate && Array.isArray(page.statuses)),
      'Malformed exact-commit status response');
    // The combined status endpoint returns the latest status for each context.
    const statuses = pages.flatMap(page => page.statuses);
    if (complete) valid(pages.every(page => page.total_count === statuses.length) && statuses.every(status => status && text(status.context)),
      'Incomplete exact-commit statuses');
    return statuses;
  }
  function branchRollup(checks) {
    const upper = value => typeof value === 'string' ? value.toUpperCase() : value;
    return [...checks.map(check => ({ __typename: 'CheckRun', name: check.name, status: upper(check.status),
      conclusion: upper(check.conclusion), detailsUrl: check.details_url || check.html_url })),
      ...commitStatuses().map(status => ({ __typename: 'StatusContext', context: status?.context,
        state: upper(status?.state), targetUrl: status?.target_url }))];
  }
  activeWorkflows();
  if (branchOnly) publishHead();
  const pr = branchOnly ? undefined : publish(false);
  function exceptionPolicy() {
    if (!equal(initialPolicy, readPolicy()) || initialPolicy.rules.some(rule => rule.type !== 'required_status_checks')) return;
    // UNSTABLE isn't proof that a required review, deploy, hook, or other
    // policy passed. Limit the exception to protection we can check in full.
    const response = gh(['api', `${branchEndpoint}/protection`], { allowFailure: true });
    let protection = null;
    if (response.status === 0) {
      protection = json(response.stdout);
      const inactive = ['required_linear_history', 'allow_force_pushes', 'allow_deletions', 'block_creations',
        'required_conversation_resolution', 'lock_branch', 'allow_fork_syncing'];
      if (!protection || !equal(requiredChecks(protection.required_status_checks ?? null, [], []).required,
        requiredChecks(initialPolicy.classic, [], []).required) ||
        protection.required_status_checks?.strict !== initialPolicy.classic?.strict ||
        Object.entries(protection).some(([key, value]) => !['url', 'required_status_checks', 'enforce_admins'].includes(key) &&
          !(inactive.includes(key) && value?.enabled === false))) return;
      // GitHub exposes classic signature protection separately.
      const signatures = gh(['api', `${branchEndpoint}/protection/required_signatures`], { allowFailure: true });
      if (signatures.status !== 0 || json(signatures.stdout)?.enabled !== false) return;
    } else if (!/Branch not protected \(HTTP 404\)/.test(response.stderr) || initialPolicy.classic !== null) return;
    const branch = ghJson(['api', branchEndpoint]);
    if (branch?.commit?.sha !== base || typeof branch.protected !== 'boolean' ||
        branch.protected !== Boolean(protection || initialPolicy.rules.length)) return;
    const repository = ghJson(['api', endpoints]);
    if (repository?.allow_squash_merge !== true || repository.archived !== false || repository.disabled !== false ||
        repository.full_name !== config.repo) return;
    const active = activeWorkflows();
    if (active.some(workflow => !Number.isSafeInteger(workflow.id) || workflow.id <= 0 || !text(workflow.path))) return;
    return { protection, active };
  }
  function reconcileSimulator(entries) {
    const proof = simulatorProof(c, candidate, base, approvedAttempt);
    if (!proof || !entries.some(entry => entry.name === proof.name && entry.status === 'IN_PROGRESS')) return;
    const checks = () => [checkRuns(true), commitStatuses(true)];
    const decision = staleSimulatorChecks(proof, candidate, entries, ...checks(), policy.required, config.statusContexts);
    if (!decision) return;
    const protection = exceptionPolicy();
    if (!protection) return;
    const pull = ghJson(['api', `${endpoints}/pulls/${pr}`]);
    if (String(pull?.number) !== String(pr) || pull.state !== 'open' || pull.draft !== false || pull.merged !== false ||
        pull.base?.repo?.full_name !== config.repo || pull.head?.repo?.full_name !== config.repo ||
        pull.base.ref !== config.base || pull.base.sha !== base || pull.head.ref !== (config.branchCI ? `${c.branch}-${candidate}` : c.branch) ||
        pull.head.sha !== candidate || pull.mergeable !== true || pull.mergeable_state !== 'unstable' || pull.auto_merge !== null) return;
    if (!equal(protection, exceptionPolicy())) return;
    const latestChecks = checks();
    const latest = view(true, true);
    identity(latest, candidate);
    if (String(latest.number) !== String(pr) || latest.state !== 'OPEN' || latest.isDraft !== false ||
        latest.mergeable !== 'MERGEABLE' || latest.mergeStateStatus !== 'UNSTABLE' || latest.autoMergeRequest !== null ||
        !['', 'APPROVED'].includes(latest.reviewDecision) || !Array.isArray(latest.statusCheckRollup)) return;
    const confirmed = staleSimulatorChecks(proof, candidate, latest.statusCheckRollup, ...latestChecks, policy.required, config.statusContexts);
    if (!equal(decision, confirmed) || !equal(proof, simulatorProof(c, candidate, base, approvedAttempt))) return;
    currentBase();
    return { decision: 'reconcile-stale-optional-xcode-cloud', repo: config.repo, pr, candidate, base, attempt: approvedAttempt,
      run: proof.run, action: proof.action, workflow: proof.workflow, planDigest: proof.planDigest, ...decision };
  }
  if (evidence) {
    // Publish the protocol verdict only. Scripts and raw run logs stay private.
    const snapshot = ghJson(prArgs('view', String(pr), '--json', 'body,state,isCrossRepository,baseRefName,headRefName,headRefOid'));
    identity(snapshot, candidate);
    open(snapshot);
    const { body } = snapshot;
    valid(typeof body === 'string', 'Missing delivery PR body');
    const marker = '<!-- workflow-kit: inline experiment -->';
    const report = `${marker}\n### Inline experiment\n\n${evidence}\n${marker}`;
    const updated = body.replace(new RegExp(`${marker}[\\s\\S]*?${marker}|$`), match => match ? report : `${body ? '\n\n' : ''}${report}`);
    if (updated !== body) gh(prArgs('edit', String(pr), '--body', updated));
  }
  const token = process.env.BUILDKITE_API_TOKEN;
  const providerCommand = deadline => (program, args, options) => {
    const remaining = Math.floor(deadline - io.now());
    if (remaining <= 0) return;
    return io.command('timeout', ['--signal=KILL', `${remaining / 1000}s`, program, ...args], {
      cwd: c.runState, env: { ...env, GIT_CEILING_DIRECTORIES: dirname(c.runState) },
      stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8', maxBuffer: 1024 * 1024, ...options,
    });
  };
  const recovery = !branchOnly && buildkiteRecovery(c, candidate, pr, token,
    (...args) => providerCommand(started())(...args), log);
  if (budget.registration === undefined) {
    budget.registration = io.now();
    writeJson(budgetFile, budget);
    registration = budget.registration + config.registrationMs;
  }
  while (true) {
    let snapshot;
    if (!branchOnly) {
      snapshot = view(true);
      identity(snapshot, candidate);
      if (snapshot.state === 'MERGED') return confirmed(snapshot);
      open(snapshot);
      currentBase();
      mergeable(snapshot);
      valid(typeof snapshot.isDraft === 'boolean', 'Missing PR draft state');
      if (snapshot.isDraft) snapshot = setDraft(false, candidate);
      mergeable(snapshot);
    } else currentBase();
    const exactRuns = config.branchCI ? checkRuns() : undefined;
    const exactRollup = exactRuns && branchRollup(exactRuns);
    const entries = snapshot?.statusCheckRollup ?? (branchOnly ? exactRollup : undefined);
    const rollup = checkRollup(entries, policy.required, config.acceptSkipped, config.statusContexts);
    const branch = !branchOnly && exactRollup ? checkRollup(exactRollup, policy.required, config.acceptSkipped, config.statusContexts) : undefined;
    const missingChecks = [...new Set([...rollup.missing, ...(branch?.missing ?? [])])];
    const failures = rollup.failures.length ? rollup.failures : branch?.failures ?? [];
    // Legacy commit statuses don't expose a verifiable app ID in the rollup.
    // For those bindings GitHub's protected CLEAN state enforces the app;
    // for CheckRuns also verify the source on the exact candidate SHA.
    const bound = policy.required.filter(check => check.app && !(exactRollup ?? entries).some(entry =>
      entry.__typename === 'StatusContext' && entry.context === check.name));
    const unverified = new Set(bound);
    const report = (state, checks) => {
      const now = io.now();
      const missing = new Set([...missingChecks, ...unverified]);
      emitProgress(registered ? 'ci_checks' : 'ci_registration', {
        expected: policy.required.length, present: policy.required.length - missing.size,
        state, mergeState: snapshot?.mergeStateStatus, checks,
        elapsedMs: Math.max(0, now - budget.start), remainingMs: Math.max(0, started() - now),
      });
    };
    const allFailures = [...rollup.failures, ...(branch?.failures ?? [])];
    const retryPending = recovery && recovery.pending(allFailures);
    if (failures.length && !retryPending) {
      report('failed');
      // Optional log reads must not turn a known red check into a wait
      // deadline or restart the CI budget. Fall back to the job's fetch path.
      const diagnosticCommand = providerCommand(Math.min(started(), io.now() + 15000));
      const evidence = diagnoseFailures(failures, config.repo, candidate, log, args => {
        const result = diagnosticCommand('gh', args);
        return result?.status === 0 && !result.error ? result.stdout : '';
      }, diagnosticCommand, token);
      if (recovery && recovery.start(evidence, allFailures, () => {
        const latest = view();
        identity(latest, candidate);
        open(latest);
        valid(latest.isDraft === false, 'PR is no longer ready for CI');
        currentBase();
      })) {
        // Reconcile the replacement against a fresh rollup before the first
        // poll delay. The snapshot that triggered the retry predates the write.
        continue;
      }
      throw new KitError(EXIT.reject, `${branchOnly ? 'Branch' : 'PR'} CI rejected the candidate`);
    }
    activeWorkflows();
    let boundReady = true;
    if (bound.length) {
      const checks = exactRuns ?? checkRuns();
      for (const check of bound) {
        const matches = checks.filter(item => item?.app?.id === check.app && item.name === check.name && item.head_sha === candidate);
        if (matches.length) unverified.delete(check);
        if (!matches.some(item => item.status === 'completed' && item.conclusion === 'success')) boundReady = false;
      }
    }
    // An empty rollup never registers CI, even when GitHub reports CLEAN.
    const allPresent = entries.length > 0 && !missingChecks.length && !unverified.size;
    if (!registered && allPresent) {
      registered = budget.registered = true;
      writeJson(budgetFile, budget);
    }
    const checksPassed = !retryPending && allPresent && boundReady && rollup.ready && (branch?.ready ?? true);
    const reconciled = !branchOnly && config.reconcileXcodeCloud && approvedAttempt && registered && !retryPending &&
      !allFailures.length && allPresent && boundReady && snapshot.mergeStateStatus === 'UNSTABLE' &&
      reconcileSimulator(entries);
    const ready = reconciled || (registered && checksPassed && (branchOnly || snapshot.mergeStateStatus === 'CLEAN'));
    // The existing poll cadence limits log volume. No timer can emit while a probe is stuck.
    report(ready ? 'ready' : allPresent ? 'pending' : 'missing', allPresent ? (checksPassed || reconciled ? 'passed' : 'pending') : undefined);
    if (reconciled) {
      writeJson(join(c.runState, 'xcode-cloud-reconciliation.json'), reconciled);
      log(`Optional Xcode Cloud reconciliation: ${JSON.stringify(reconciled)}\n`);
    }
    if (ready) {
      if (!branchOnly) break;
      currentBase();
      log(`Branch CI passed for ${candidate} against ${base}. Reuse artifacts from these exact-commit checks:\n`);
      for (const entry of entries) {
        const url = checkUrl(entry.detailsUrl ?? entry.targetUrl);
        log(`${JSON.stringify(entry.name ?? entry.context)}${url ? `: ${url.href}` : ''}\n`);
      }
      budget.passed = true;
      writeJson(budgetFile, budget);
      return;
    }
    io.sleep(Math.min(15000, Math.max(0, started() - io.now())));
  }
  currentBase();
  const result = gh(prArgs('merge', String(pr), '--squash', '--delete-branch', '--match-head-commit', candidate,
    ...(cliCorrection(c) ? ['--subject', `CLI correction for experiment #${c.issue}`, '--body', 'Code-only correction; a fresh experiment is required.'] : [])),
  { cwd: c.runState, allowFailure: true });
  if (result.status !== 0) log(result.stderr);
  const snapshot = view(); // exactly one bounded read-back, even on an ambiguous failure
  if (snapshot.state === 'OPEN') currentBase();
  return confirmed(snapshot);
}

export function prCi(args) {
  const c = context(args, 'pr-ci');
  requireThat(c.step === 'land', 'pr-ci land --commit SHA --base-commit SHA');
  return withRun(c, r => emit({ commit: land(r, r.values.commit, r.values['base-commit'], log => process.stderr.write(log)) }));
}
