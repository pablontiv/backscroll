import { readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { readFile } from './lane.mjs';
import { lstat, repoSlug, requireThat } from './runtime.mjs';

export const dagsDirectory = () => process.env.DAGU_DAGS_DIR || join(process.env.DAGU_HOME || join(homedir(), '.dagu'), 'dags');
// Keep the historical location: pinned kits and the retirement migration
// still read existing landing journals and notice receipts here.
export const retiredWorkflowName = ['dag', 'rca'].join('-');
export const sharedJournalDirectory = (dags = dagsDirectory()) => join(dags, `.${retiredWorkflowName}`);
export const laneLinkDirectory = dags => join(dags, '.lanes');
export const dagExtension = /(?<!\.test)\.ya?ml$/;
const laneName = /^[a-z0-9][a-z0-9-]*$/;

function entries(path) {
  try { return readdirSync(path, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}

/** Legacy Dagu links are distinct from the lane-directory registrations. */
function legacyDagLinks(dags) {
  return entries(dags).flatMap(entry => {
    const { name } = entry;
    if (!entry.isSymbolicLink() || !dagExtension.test(name)) return [];
    try {
      const path = realpathSync(join(dags, name));
      if (statSync(path).isFile()) return [{ name: name.replace(dagExtension, ''), path }];
    } catch { /* A dangling or retired DAG entry cannot run. */ }
    return [];
  });
}

/** Explicit links take precedence. DAG entries provide the migration fallback. */
export function discoverLanes(dags = dagsDirectory()) {
  const byDir = new Map();
  const lanes = new Map();
  const add = (dir, name, explicit) => {
    if (byDir.has(dir) || basename(dir) !== '.dagu' || !laneName.test(name) || lanes.has(name)) return;
    const file = join(dir, 'lane.env');
    try {
      const env = parseEnv(readFile(file, 65536));
      if (explicit && (env.LANE_NAME !== name || !repoSlug.test(env.GH_REPO ?? '') || !isAbsolute(env.REPO_ROOT ?? ''))) return;
      if (env.LANE_NAME && env.LANE_NAME !== name) return;
      const root = dirname(dir);
      const lane = { name, dir, root, file, env, dags: /** @type {string[]} */ ([]) };
      byDir.set(dir, lane);
      lanes.set(name, lane);
    } catch { /* Not a readable lane registration. Other lanes remain usable. */ }
  };
  const links = laneLinkDirectory(dags);
  for (const entry of entries(links)) {
    if (!entry.isSymbolicLink()) continue;
    try { add(realpathSync(join(links, entry.name)), entry.name, true); }
    catch { /* Stale lane link. */ }
  }
  for (const { name, path } of legacyDagLinks(dags)) {
    const dir = dirname(path);
    add(dir, basename(dirname(dir)), false);
    const lane = byDir.get(dir);
    if (lane && !lane.dags.includes(name)) lane.dags.push(name);
  }
  return [...lanes.values()];
}

export function registeredLaneFile(name) {
  const lane = discoverLanes().find(lane => lane.name === name);
  requireThat(lane, `No registered lane named ${name}`);
  // Lookup for local execution, unlike inventory on an authority with clones.
  requireThat(lane.env.LANE_NAME === name && isAbsolute(lane.env.REPO_ROOT ?? '') &&
    resolve(lane.env.REPO_ROOT) === lane.root, 'Registered lane identity mismatch');
  return lane.file;
}

/** Lane-owned selector, with the existing convention as the migration default. */
export const laneSelector = lane => resolve(lane.dir, lane.env.LANE_SELECTOR || 'next-issue.sh');

if (import.meta.main) {
  const lanes = discoverLanes(process.argv[2]);
  console.log(JSON.stringify(lanes.map(lane => ({ name: lane.name, dir: lane.dir, root: lane.root,
    repo: lane.env.GH_REPO || null, selector: laneSelector(lane) }))));
}