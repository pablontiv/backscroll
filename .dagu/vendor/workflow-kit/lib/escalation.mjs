// Shared by recover.mjs (an issue that Delivery could not finish) and
// stall.mjs (an infrastructure failure that keeps repeating).
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXIT, KitError } from './runtime.mjs';

export const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url));
export const role = name => readFileSync(new URL(`./escalation/${name}.md`, import.meta.url), 'utf8');

export const read = path => readFileSync(path, 'utf8');
export const json = path => existsSync(path) ? JSON.parse(read(path)) : undefined;
export const write = (path, value) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(`${path}.tmp`, typeof value === 'string' ? value : JSON.stringify(value));
  renameSync(`${path}.tmp`, path);
};
export const emit = value => console.log(JSON.stringify(value));

// The caller's Dagu step retries exit 75.
export function command(tool, args, input = undefined) {
  const result = spawnSync(tool, args, { input, encoding: 'utf8', maxBuffer: 1 << 26 });
  if (result.status === 0) return result.stdout;
  throw new KitError(EXIT.transient, `${tool} ${args.slice(0, 2).join(' ')}: ${(result.stderr || result.error?.message || '').trim()}`);
}

/** The last line of an investigation decides the route. */
export function parseRoute(answer, verbs) {
  const [, verb, reason] = /^ROUTE: ([A-Z]+) (\S.*)$/.exec(answer.trim().split('\n').at(-1)) ?? [];
  return verbs.includes(verb) ? { route: verb, reason } : { route: 'UNPARSED' };
}

/** Start or reuse the issue's T3 thread. This is the only way to reach Pones. */
export function notify({ lane, project, title, thread, runId, issue = undefined, trackOpen = false, signature = undefined, receipt = undefined, message }) {
  return command(process.execPath, [cli, 'notify', '--project', project, '--lane', lane, '--title', title,
    '--state-file', thread, '--run-id', runId,
    ...(receipt ? ['--required', '--receipt-file', receipt] : trackOpen ? ['--track-open-thread'] : ['--untracked-start-file', `${thread}.untracked`]),
    ...(signature ? ['--signature', signature] : []),
    ...(issue ? ['--issue', String(issue)] : [])], message).trim();
}
