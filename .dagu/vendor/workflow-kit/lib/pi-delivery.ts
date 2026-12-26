import { randomUUID } from 'node:crypto';
import { open, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isBashToolResult, SettingsManager, type ExtensionAPI } from '@earendil-works/pi-coding-agent';
import bashIdleWatchdog from './bash-idle-watchdog.ts';

const CONTEXT_TARGET = 100_000;
const OUTPUT_LIMIT = 8 * 1024;
const EDGE_BYTES = 3800; // Leave space for the spill path and exit status.

export default function piDelivery(pi: ExtensionAPI) {
  bashIdleWatchdog(pi);

  // The CLI has no per-invocation compaction setting. Override the effective
  // settings in this Pi process, not the model window or any settings file.
  // This keeps Pi's native between-turn compaction and overflow recovery.
  const original = SettingsManager.prototype.getCompactionSettings;
  const deliverySettings: typeof original = function (this: SettingsManager, model) {
    const window = (model as { contextWindow?: number } | undefined)?.contextWindow;
    if (!window || window < 1) return original.call(this, model);
    const reserve = Math.min(16_384, Math.floor(window / 4));
    return {
      enabled: true,
      reserveTokens: Math.max(reserve, window - CONTEXT_TARGET),
      keepRecentTokens: Math.min(20_000, Math.floor((window - reserve) / 4)),
    };
  };
  pi.on('session_start', () => { SettingsManager.prototype.getCompactionSettings = deliverySettings; });
  pi.on('session_shutdown', () => {
    if (SettingsManager.prototype.getCompactionSettings === deliverySettings) {
      SettingsManager.prototype.getCompactionSettings = original;
    }
  });

  // Keep the original brief pointer in the system prompt when Pi replaces old
  // turns. Acceptance criteria and git state are authoritative on disk.
  pi.on('before_agent_start', (event, ctx) => {
    const first = ctx.sessionManager.getBranch().find(entry => entry.type === 'message' && entry.message.role === 'user');
    const content = first?.type === 'message' && first.message.role === 'user' ? first.message.content : undefined;
    const task = typeof content === 'string' ? content : content?.map(part => part.type === 'text' ? part.text : '').join('\n');
    event.systemPromptOptions.appendSystemPrompt += `\n\nDelivery task:\n${task || event.prompt}\nAfter compaction, reread the staged task and acceptance criteria as needed. Check the current working tree and HEAD before assuming what was committed.`;
  });

  // Keep Pi's Bash execution, cancellation and output updates intact. Reuse
  // its raw spill for very large commands rather than buffering it again.
  pi.on('tool_result', async event => {
    if (!isBashToolResult(event)) return;
    const result = event.structuredContent;
    if (!result || typeof result !== 'object' || !('output' in result) || typeof result.output !== 'string') return;
    let path = event.details?.fullOutputPath;
    if (!path) {
      if (result.truncated || Buffer.byteLength(result.output) <= OUTPUT_LIMIT) return;
      path = join(tmpdir(), `a4s-bash-${randomUUID()}.log`);
      await writeFile(path, result.output, { flag: 'wx', mode: 0o600 });
    }
    const file = await open(path, 'r');
    let preview: string;
    try {
      const { size } = await file.stat();
      if (size <= OUTPUT_LIMIT) return; // Pi may have spilled on line count alone.
      const head = Buffer.alloc(EDGE_BYTES);
      const tail = Buffer.alloc(EDGE_BYTES);
      const [first, last] = await Promise.all([
        file.read(head, 0, head.length, 0),
        file.read(tail, 0, tail.length, size - tail.length),
      ]);
      const start = new TextDecoder().decode(head.subarray(0, first.bytesRead), { stream: true });
      let offset = 0;
      while (offset < last.bytesRead && (tail[offset] & 0xc0) === 0x80) offset++;
      preview = `${start}\n\n[Output omitted; full output: ${path}]\n\n${tail.toString('utf8', offset, last.bytesRead)}`;
    } finally {
      await file.close();
    }
    const status = result.exit_code === 0 ? '' : `\n\nCommand exited with code ${result.exit_code}`;
    return {
      content: [{ type: 'text', text: preview + status }],
      details: { ...event.details, fullOutputPath: path },
      structuredContent: { ...result, output: preview, truncated: true, full_output_path: path },
    };
  });
}
