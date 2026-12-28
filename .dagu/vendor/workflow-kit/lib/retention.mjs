import { readFileSync } from 'node:fs';
import { EXIT, requireThat } from './runtime.mjs';

// Long enough never to remove a run. Unset and 0 both mean 30
// days, and hist_retention_runs removes the oldest run once its limit is hit.
export const RETENTION_DAYS = 36500;

// Whether a quoted or flow value may continue on the next line, where a line
// that looks like a top-level key would be plain text.
function leavesOpen(line) {
  let plain = '';
  let depth = 0;
  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (char === '#' && /(?:^|\s)$/.test(plain)) break;
    // Quotes and brackets are plain text except where a value can start.
    const starts = (depth ? /[:,[{?]\s*(?:[!&]\S*\s+)*$/ : /^(?:.*:\s+|\s*(?:[-?]\s+)*)(?:[!&]\S*\s+)*$/).test(plain);
    if (starts && (char === '"' || char === "'")) {
      const closed = (char === '"' ? /"(?:[^"\\]|\\.)*"/y : /'(?:[^']|'')*'(?!')/y);
      closed.lastIndex = i;
      if (!closed.test(line)) return true;
      i = closed.lastIndex - 1;
      plain += 'x';
      continue;
    }
    if ((char === '{' || char === '[') && (starts || depth)) depth++;
    else if ((char === '}' || char === ']') && depth) depth--;
    plain += char;
  }
  return depth > 0;
}

/**
 * Check that no document of a DAG file lets Dagu remove history. This reads
 * the plain top-level keys instead of parsing YAML: any other spelling of the
 * required key counts as missing, and so does a key after a value that may
 * span lines, so an unreadable form is rejected.
 * @param {string} contents
 * @returns {{ line: number, reason: string }[]}
 */
export function auditRetention(contents) {
  // Other line breaks could hide a key from this check but not from Dagu.
  if (/\r(?!\n)|[\x85\u2028\u2029]/.test(contents)) return [{ line: 1, reason: 'DAG file must use LF or CRLF line breaks only' }];
  const violations = [];
  let start = 1;
  let days = false;
  let used = false;
  let open = false;
  const finish = () => {
    if (used && !days) violations.push({ line: start, reason:
      `DAG document must set hist_retention_days: ${RETENTION_DAYS} on its own line, before any value that spans lines` });
  };
  for (const [index, raw] of contents.replace(/^\uFEFF/, '').split(/\r?\n/).entries()) {
    const number = index + 1;
    // A document may start on its marker line: `--- {steps: []}`.
    const marker = /^(?:---|\.\.\.)(?=\s|$)\s*/.exec(raw);
    const line = marker ? raw.slice(marker[0].length) : raw;
    if (marker) {
      finish();
      [start, days, used, open] = [number, false, false, false];
    }
    if (/^\s*(?:#|$)/.test(line)) continue;
    used = true;
    if (/^["']?hist_retention_runs["']?\s*:/.test(line)) {
      violations.push({ line: number, reason: 'hist_retention_runs removes Dagu history' });
    }
    const match = /^(["']?)hist_retention_days\1\s*:\s+(\d+)\s*(?:#.*)?$/.exec(line);
    if (match && !open) {
      days = true;
      if (Number(match[2]) < RETENTION_DAYS) {
        violations.push({ line: number, reason: `hist_retention_days must be at least ${RETENTION_DAYS}` });
      }
    }
    open ||= leavesOpen(line);
  }
  finish();
  return violations;
}

/** @param {string[]} args DAG files */
export function dagRetention(args) {
  requireThat(args.length > 0, 'Usage: workflow-kit dag-retention FILE...');
  let failed = false;
  for (const path of args) {
    for (const { line, reason } of auditRetention(readFileSync(path, 'utf8'))) {
      failed = true;
      console.error(`${path}:${line}: ${reason}`);
    }
  }
  return failed ? EXIT.reject : EXIT.pass;
}
