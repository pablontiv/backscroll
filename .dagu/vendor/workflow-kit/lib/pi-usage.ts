import { writeFileSync } from 'node:fs';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';

const counts = (usage?: { input: number; cacheRead: number; cacheWrite: number; output: number }) =>
  usage && { input: usage.input, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite, output: usage.output };

// --no-session still has an in-memory session. Export only measurements, not
// the entries themselves, and leave Pi in its original output mode.
export default function (pi: ExtensionAPI) {
  const path = process.env.A4S_PI_USAGE_FILE;
  if (!path) return;
  const expected = process.env.A4S_PI_ROUTE_MODEL;
  const effort = process.env.A4S_PI_ROUTE_EFFORT;
  let model: string | undefined;
  let thinking: string | undefined;
  let start = 0;
  const guard = (ctx: ExtensionContext) => {
    const selected = ctx.model && `${ctx.model.provider}/${ctx.model.id}`;
    const level = pi.getThinkingLevel();
    if (expected && (selected !== expected || level !== effort)) {
      exportUsage(ctx, { model: selected, thinking: level });
      // Pi reports extension exceptions but can continue; terminate the
      // routed child before any request on the wrong or clamped route.
      console.error('Routing paused: Pi could not select the requested model and effort.');
      process.exit(69);
    }
  };
  pi.on('session_start', (_event, ctx) => {
    model = ctx.model && `${ctx.model.provider}/${ctx.model.id}`;
    thinking = pi.getThinkingLevel();
    if (expected) start = ctx.sessionManager.getEntries().length;
    guard(ctx);
  });
  if (expected) pi.on('before_provider_request', (_event, ctx) => guard(ctx));
  pi.on('session_shutdown', (_event, ctx) => exportUsage(ctx));

  function exportUsage(ctx: ExtensionContext, blocked?: { model?: string; thinking?: string }) {
    try {
      const entries = ctx.sessionManager.getEntries().slice(start).flatMap<unknown>(entry => {
        const { type } = entry;
        if (type === 'message') {
          const { message } = entry;
          const { role } = message;
          if (role === 'assistant') {
            const { provider, model, responseModel, thinkingLevel, stopReason } = message;
            return [{ type, message: { role, provider, model, responseModel, thinkingLevel, stopReason, usage: counts(message.usage) } }];
          }
          if (role === 'user') return [{ type, message: { role } }];
          if (role === 'toolResult' && message.usage) return [{ type, message: { role, usage: counts(message.usage) } }];
        }
        if (type === 'compaction' || type === 'branch_summary') return [{ type, usage: counts(entry.usage) }];
        if (type === 'usage') return [{ type, provider: entry.provider, model: entry.model, usage: counts(entry.usage) }];
        return [];
      });
      writeFileSync(path, JSON.stringify({ model, thinking, blocked, entries }), { mode: 0o600 });
    } catch {
      console.error('pi usage: could not export measurements');
    }
  }
}
