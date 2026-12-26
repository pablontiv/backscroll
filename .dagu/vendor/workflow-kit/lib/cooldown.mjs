// Pacing after an infrastructure failure: automatic selection passes over the
// issue for 15 minutes. An explicit request overrides its own cooldown.
import { join } from 'node:path';
import { readJson, writeJson } from './lane.mjs';
import { directory, EXIT, identifier, KitError, positive, requireThat } from './runtime.mjs';

const cooldownMs = 15 * 60_000;
const cooldownFile = state => join(state, 'service', 'cooldowns.json');

export function recordCooldown(state, issue, runId, now = Date.now()) {
  requireThat(positive.test(issue) && identifier.test(runId), 'Missing failed issue or run ID');
  directory(join(state, 'service'), { create: true });
  const prior = readJson(cooldownFile(state)) ?? {};
  // The caller's step can retry; don't move this run's deadline.
  if (prior[issue]?.runId === runId) return;
  const active = Object.fromEntries(Object.entries(prior).filter(([, record]) => record?.until > now));
  writeJson(cooldownFile(state), { ...active, [issue]: { runId, until: now + cooldownMs } });
}

/** @param {string} state @param {string} [requested] */
export function coolingDown(state, requested) {
  let cooldowns;
  return number => {
    if (String(number) === requested) return false;
    // Read only when a cooldown matters. Unknown state is an infrastructure
    // failure: no issue can be judged from it.
    try { cooldowns ??= readJson(cooldownFile(state)) ?? {}; }
    catch (error) { throw new KitError(EXIT.transient, `Could not read issue cooldowns: ${error.message}`); }
    const until = cooldowns[number]?.until;
    return Number.isSafeInteger(until) && until > Date.now();
  };
}
