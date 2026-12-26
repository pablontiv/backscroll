import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { loadLane } from './lane.mjs';
import { independentReviewRoute, isPiRole, loadRouting, pause, resolveEscalationRoute, resolveRoute } from './routing.mjs';
import { atomicWrite, directory, EXIT, main } from './runtime.mjs';

const identity = value => typeof value === 'string' && /^[\w][\w.:-]{0,199}$/.test(value) ? value : null;
const selection = (provider, model, effort) => ({ provider: identity(provider), model: identity(model), effort: identity(effort) });
const same = (actual, requested) => Object.keys(requested).every(key => actual[key] === requested[key]);

function plan(args) {
  const { A4S_PI_ROLE: role, A4S_PI_LANE: lane, A4S_PI_ROUTE_DIR: dir, A4S_PI_AUTHOR_MODELS: authors } = process.env;
  if (!isPiRole(role)) throw pause('unknown Pi role');
  if (!isAbsolute(lane ?? '') || !isAbsolute(dir ?? '')) throw pause('Pi role requires absolute A4S_PI_LANE and A4S_PI_ROUTE_DIR paths');
  const end = args.indexOf('--');
  if (args.slice(0, end < 0 ? args.length : end).some(arg => /^--(?:model|models|provider|thinking)(?:=|$)/.test(arg))) {
    throw pause('Pi role owns model and thinking flags');
  }
  const config = loadLane(lane);
  const routing = role === 'escalation' ? undefined : loadRouting(config.root, config.env);
  const route = role === 'escalation' ? resolveEscalationRoute(config) :
    role === 'qa' ? independentReviewRoute(routing, authors ? authors.split(',') : []) :
      resolveRoute(routing, role, { parent: routing.env.ROUTING_PARENT_PROVIDER, transport: 'pi' });
  const [provider, model] = route.piModel.split('/');
  const requested = selection(provider, model, route.piEffort);
  if (Object.values(requested).includes(null)) throw pause('invalid Pi route identity');
  directory(dir, { create: true });
  const file = join(dir, `${role}-${randomUUID()}.json`);
  writeFileSync(file, `${JSON.stringify({ version: 1, role, requested, startup: null, observed: [], usage: null,
    exit_code: null, status: 'pending' })}\n`, { flag: 'wx', mode: 0o600 });
  // One field per line for the launcher. Nothing here is shell code.
  console.log(`${route.piModel}\n${route.piEffort}\n${file}`);
}

function observe(entries) {
  const turns = new Map();
  const sums = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
  let calls = 0, measured = 0;
  for (const entry of entries) {
    const message = entry?.type === 'message' ? entry.message : undefined;
    if (message?.role === 'assistant') {
      const response = message.responseModel;
      const turn = { ...selection(message.provider, message.model, message.thinkingLevel),
        response_model: typeof response === 'string' && response.length <= 201 && !/\p{Cc}/u.test(response) ? response : null };
      if (response != null && !turn.response_model) turn.model = null;
      turns.set(JSON.stringify(turn), turn);
    } else if (!['compaction', 'branch_summary', 'usage'].includes(entry?.type) &&
      !(message?.role === 'toolResult' && message.usage)) continue;
    calls++;
    const usage = message?.usage ?? entry.usage;
    const keys = Object.keys(sums);
    const values = keys.map(key => usage?.[key]);
    // Pi zero-fills when the provider doesn't report usage.
    if (!values.every(n => Number.isSafeInteger(n) && n >= 0) || !values.some(Boolean)) continue;
    measured++;
    for (const key of keys) sums[key] += usage[key];
  }
  return { observed: [...turns.values()], usage: { calls, measured, totals: measured ? sums : null } };
}

/** @param {string[]} args */
function finish([file, measurements, code]) {
  const report = JSON.parse(readFileSync(file, 'utf8'));
  const { requested } = report;
  let data;
  try { data = JSON.parse(readFileSync(measurements, 'utf8')); } catch { /* Missing observation is not a match. */ }
  const selected = value => {
    const parts = typeof value?.model === 'string' ? value.model.split('/') : [];
    return selection(parts.length === 2 ? parts[0] : null, parts.length === 2 ? parts[1] : null, value?.thinking);
  };
  report.startup = data ? selected(data) : null;
  if (data?.blocked) report.blocked = selected(data.blocked);
  if (Array.isArray(data?.entries)) Object.assign(report, observe(data.entries));
  const actual = [report.startup, report.blocked, ...report.observed].filter(Boolean);
  const mismatch = actual.some(turn => Object.keys(requested).some(key => turn[key] !== null && turn[key] !== requested[key]) ||
    (turn.response_model && ![requested.model, `${requested.provider}/${requested.model}`].includes(turn.response_model)));
  const missing = !report.startup || !report.observed.length || actual.some(turn => !same(turn, requested));
  report.exit_code = Number(code);
  report.status = mismatch ? 'mismatch' : code !== '0' ? 'failed' : missing ? 'missing' : 'matched';
  atomicWrite(file, `${JSON.stringify(report)}\n`);
  if (mismatch || (code === '0' && missing)) throw pause(`${report.role} Pi route ${report.status} (see route record)`);
  if (code !== '0') console.error(`Pi role ${report.role} failed (exit ${code}; see route record).`);
}

await main(() => {
  const [operation, ...args] = process.argv.slice(2);
  if (operation === 'plan') return plan(args);
  if (operation === 'finish') return finish(args);
  throw pause('unknown Pi routing operation');
});
