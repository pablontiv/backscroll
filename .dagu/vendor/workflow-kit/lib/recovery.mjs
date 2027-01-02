import { relayRecoveryNotice } from './recovery-notice.mjs';
import { readJson, writeJson } from './lane.mjs';
import { evidenceDigest } from './review.mjs';
import { EXIT, requireThat } from './runtime.mjs';

// Under the fleet digest lock. Only a complete census can retire items. A
// pending batch survives a crash between the T3 receipt and our local save.
export function reconcileExclusionDigest(path, items, notice) {
  const state = readJson(path) ?? { sequence: 0, notified: {} };
  const fingerprint = value => evidenceDigest(JSON.stringify(value));
  const confirm = () => Object.assign(state.notified, state.pending.items);
  let changed = Boolean(state.pending);
  if (state.pending) {
    if (notice(state.pending.sequence, '', true)) confirm();
    delete state.pending;
  }
  const current = new Map(items.map(({ legacy, ...item }) => [item.url, fingerprint(item)]));
  for (const { url, legacy } of items) {
    if (legacy && state.notified[url] === fingerprint(legacy)) {
      state.notified[url] = current.get(url);
      changed = true;
    }
  }
  for (const url of Object.keys(state.notified)) {
    if (!current.has(url)) {
      delete state.notified[url];
      changed = true;
    }
  }
  const fresh = items.filter(item => state.notified[item.url] !== current.get(item.url));
  if (fresh.length) {
    state.pending = { sequence: ++state.sequence, items: Object.fromEntries(fresh.map(item => [item.url, current.get(item.url)])) };
    writeJson(path, state);
    const body = 'Issues bloqueados sin recuperación asignada\n\n' +
      fresh.map(({ url, title, reason, action }) =>
        `- ${title} — ${url}. Motivo: ${reason}. Acción de Pones: ${action}`).join('\n') +
      `\n\n${relayRecoveryNotice}`;
    const receipt = notice(state.pending.sequence, body, false);
    if (receipt === 'waiting') {
      console.warn('Stranded exclusion digest deferred: T3 thread is waiting for input');
      return;
    }
    requireThat(receipt === true, 'Stranded exclusion digest receipt is missing', EXIT.transient);
    confirm();
    delete state.pending;
  }
  if (changed || fresh.length) writeJson(path, state);
}
