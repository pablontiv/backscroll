import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const templates = fileURLToPath(new URL('./templates/', import.meta.url));

/** @param {string} [check] */
export function renderTemplate(source, lane, check = undefined) {
  const values = { LANE: lane.name, REPO_ROOT: lane.root, GH_REPO: lane.repo, BASE: lane.base, HOME: homedir(), CHECK: check };
  return readFileSync(join(templates, source), 'utf8')
    .replace(/__(LANE|REPO_ROOT|GH_REPO|BASE|HOME|CHECK)__/g, (_, key) => {
      if (values[key] === undefined) throw new Error(`Template ${source} requires ${key}`);
      return values[key];
    });
}
