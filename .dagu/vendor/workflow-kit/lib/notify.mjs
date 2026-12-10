import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { atomicWrite, directory, EXIT, finalLine, KitError, locked, lstat, options, requireThat, run, text } from './runtime.mjs';

const counter = /^[1-9][0-9]{0,8}$/;
// The ID becomes a positional CLI argument on reuse, not an option.
const threadId = /^[A-Za-z0-9_][A-Za-z0-9_.:-]*$/;

export function notify(args) {
  const { values } = options(args, { project: { type: 'string' }, title: { type: 'string' },
    'state-file': { type: 'string' }, required: { type: 'boolean' } });
  const { project, title, required, 'state-file': stateArg } = values;
  const cap = process.env.T3_NOTIFY_MAX_SENDS || '5';
  requireThat(text(project) && !project.startsWith('-') && text(title) && (stateArg === undefined || text(stateArg)),
    'notify --project DIR --title TITLE [--state-file PATH] [--required] < message');
  requireThat(counter.test(cap), 'T3_NOTIFY_MAX_SENDS must be a positive integer of up to nine digits');
  const state = stateArg === undefined ? undefined : resolve(stateArg);
  let message = readFileSync(0, 'utf8');
  requireThat(text(message), 'notify needs a nonempty message on stdin');
  const t3 = process.env.T3_BIN || 't3';
  const send = (command, body) => run(t3, command, { input: body, stdio: ['pipe', 'pipe', 'inherit'] });
  function deliver() {
    if (state) {
      const stat = lstat(state);
      requireThat(!stat || stat.isFile(), 'Expected a regular T3 state file');
      if (stat) {
        const [id, count] = readFileSync(state, 'utf8').split(/\r?\n/).filter(text);
        if (threadId.test(id ?? '')) {
          if (counter.test(count ?? '') && Number(count) < Number(cap) && send(['thread', 'send', id, '-'], message).status === 0) {
            atomicWrite(state, `${id}\n${Number(count) + 1}\n`);
            console.log(id);
            return;
          }
          message = `${message.trimEnd()}\n\nPrevious T3 thread: ${id}\n`;
        }
      }
    }
    const result = send(['thread', 'start', '--title', title,
      '--provider', process.env.T3_NOTIFY_PROVIDER || 'antigravity-ops',
      '--model', process.env.T3_NOTIFY_MODEL || 'gemini-4-neon',
      '--option', `thought_level=${process.env.T3_NOTIFY_THOUGHT_LEVEL || 'medium'}`, project, '-'], message);
    requireThat(result.status === 0, 'T3 thread start failed', EXIT.transient);
    if (state) {
      const id = finalLine(result.stdout.toString('utf8'));
      requireThat(threadId.test(id), 'T3 returned no usable thread ID', EXIT.transient);
      atomicWrite(state, `${id}\n1\n`);
    }
    process.stdout.write(result.stdout);
  }
  try {
    if (state) {
      directory(dirname(state), { create: true });
      locked(`${state}.lock`, deliver);
    } else deliver();
  } catch (error) {
    if (required || (error instanceof KitError && error.status === EXIT.usage)) throw error;
    console.error(`workflow-kit notify (best effort): ${error.message}`);
  }
}
