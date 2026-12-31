import { readdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { EXIT, lstat, requireThat } from './runtime.mjs';

// #2679 already uses this owner declaration for scheduled admission. Keep
// one manifest: operational is ordinary registration, not first-run admission.
export const manifest = 'scheduled-dags.json';
export const declaration = `.dagu/${manifest}`;
const dagFile = /^[a-zA-Z0-9_-]+\.ya?ml$/;
export const operational = mode => mode === 'operational' || mode === 'approved';
export const stem = file => file.replace(/\.ya?ml$/, '');
// Experiment roots and children can have the same filename during a migration.
// The marker travels with the content, including when rolled back.
export const experimentChild = path => /-experiment\.ya?ml$/.test(path) &&
  lstat(path)?.isFile() && /^# a4s-experiment-subdag\r?$/m.test(readFileSync(path, 'utf8'));

export function declarations(body) {
  if (body === undefined) return new Map();
  let value;
  try { value = JSON.parse(body); } catch { /* Report a stable diagnostic. */ }
  requireThat(value && !Array.isArray(value) && typeof value === 'object', `Invalid ${manifest}`, EXIT.reject);
  const entries = Object.entries(value);
  requireThat(new Set(entries.map(([file]) => stem(file))).size === entries.length && entries.every(([file, mode]) =>
    dagFile.test(file) && ['operational', 'approved', 'pending-host-approval'].includes(mode)),
  `Expected unique root DAG filenames and explicit purposes in ${manifest}`, EXIT.reject);
  return new Map(entries);
}

export function declarationsIn(dir) {
  const path = join(dir, manifest);
  const stat = lstat(path);
  requireThat(!stat || stat.isFile(), `Expected a regular ${manifest}`, EXIT.reject);
  return declarations(stat && readFileSync(path, 'utf8'));
}

export function warnUndeclared(file) {
  console.error(`warn ${file}: not declared operational by its owner; leaving existing registration unchanged`);
}

export function dagRegistration([arg, registry, ...extra]) {
  if (arg !== '--inventory') {
    requireThat(arg && !registry && !extra.length, 'dag-registration DAG_FILE | --inventory DAGS_DIR');
    const dir = realpathSync(dirname(arg));
    const file = join(dir, basename(arg));
    requireThat(lstat(file)?.isFile() && !experimentChild(file) && declarationsIn(dir).get(basename(arg)) === 'operational',
      `${arg} is not an owner-declared operational DAG`, EXIT.reject);
    return;
  }
  requireThat(registry && !extra.length, 'dag-registration --inventory DAGS_DIR');
  const inventory = new Map();
  for (const file of readdirSync(registry).filter(file => dagFile.test(file))) {
    let path;
    try { path = realpathSync(join(registry, file)); }
    catch { warnUndeclared(file); continue; }
    const dir = dirname(path);
    if (!inventory.has(dir)) {
      let entries = new Map();
      try { entries = declarationsIn(dir); }
      catch (error) { console.error(`warn ${dir}: ${error.message}; not adding registrations`); }
      inventory.set(dir, entries);
    }
    if (experimentChild(path) || !operational(inventory.get(dir).get(basename(path)))) warnUndeclared(file);
  }
  // Approved schedules go through the separate first-run admission path.
  console.log(JSON.stringify(Object.fromEntries([...inventory].map(([dir, entries]) =>
    [dir, [...entries].flatMap(([name, mode]) => mode === 'operational' && !experimentChild(join(dir, name)) ? [name] : [])]))));
}
