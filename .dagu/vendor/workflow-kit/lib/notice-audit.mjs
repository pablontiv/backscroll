import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

const direct = /\bt3-notify\.sh\b|\bdelivery\.sh['"]?[\s,]+['"]?notify\b|(?:\bt3\b|\$(?:\{(?:DAGU_)?T3_BIN[^}]*\}|(?:DAGU_)?T3_BIN\b))['"]?[\s,\[]+['"]?thread['"]?[\s,]+['"]?(?:start|send)\b/i;
const genericNotify = /(?:\bworkflow-kit|\bcli\.mjs)['"]?[\s,]+['"]?notify\b/i;
const experimentPass = /\bexperiment(?:[\s_-]+verdict)?[\s:_-]+\**PASS\b/i;
const failure = /\b(?:fail(?:ure|ed)?|escalat\w*|infrastructure|incident|rejected|inconclusive|non[-_ ]PASS|not[-_ ]PASS)\b|\[dag-rca\]/i;
const code = /\.(?:sh|bash|zsh|ya?ml|[cm]?js|ts|py)$/i;
const ignoredDirectories = new Set(['.git', 'state', 'worktrees', 'node_modules']);

export function auditLaneNotices(repoRoot) {
  const violations = [];
  const lane = join(repoRoot, '.dagu');
  function inspect(path, contents) {
    const file = relative(repoRoot, path);
    const lines = contents.split(/\r?\n/);
    for (let index = 0; index < lines.length; index++) {
      const start = index;
      let command = lines[index];
      if (/^\s*(?:#|\/\/)/.test(command)) continue;
      while (/\\\s*$|\|\s*$/.test(command) && index + 1 < lines.length) {
        command = command.trimEnd().replace(/\\$/, '') + ' ' + lines[++index].trimStart();
      }
      const uncheckedKitNotice = genericNotify.test(command) && failure.test(command) && !/\[dag-rca\]/i.test(command);
      if (!(direct.test(command) || uncheckedKitNotice) || (experimentPass.test(command) && !failure.test(command))) continue;
      violations.push({
        file,
        line: start + 1,
        text: command.trim(),
        reason: 'Direct T3 notice may bypass the workflow-kit RCA gate',
      });
    }
  }
  function walk(dir) {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      if (dir === lane && error.code === 'ENOENT') return;
      throw error;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!ignoredDirectories.has(entry.name) && path !== join(lane, 'vendor', 'workflow-kit')) walk(path);
      } else if ((entry.isFile() || entry.isSymbolicLink()) && !/\.test\.ya?ml$/i.test(entry.name)) {
        const contents = readFileSync(path, 'utf8');
        if (code.test(entry.name) || /^#![^\n]*\b(?:bash|sh|zsh|node|python[23]?)\b/.test(contents)) inspect(path, contents);
      }
    }
  }
  walk(lane);
  return { ok: violations.length === 0, violations };
}
