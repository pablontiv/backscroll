import { closeSync, constants, fstatSync, mkdtempSync, openSync, opendirSync, readSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { atomicWrite, directory } from './runtime.mjs';

const fileLimit = 128 * 1024;
const truncated = Buffer.from('[Truncated to the last 128 KiB]\n');

function diagnosticTail(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) return;
    const length = Math.min(stat.size, fileLimit);
    const start = stat.size - length;
    const bytes = Buffer.alloc(length);
    let read = 0;
    while (read < length) {
      const n = readSync(fd, bytes, read, length - read, start + read);
      if (!n) break;
      read += n;
    }
    const data = bytes.subarray(0, read);
    return { data: start ? Buffer.concat([truncated, data]) : data, partial: start > 0 || read < length };
  } finally { closeSync(fd); }
}

// Snapshot only diagnostics from the hook's private artifact tree, never its
// checkout, TMPDIR, or device captures. A missing or unreadable file is not a
// new gate failure. Bound traversal as well as retained bytes.
export function retainControlEvidence(source, attempt) {
  let archive;
  let entries = 0;
  let files = 0;
  let partial = false;
  function visit(relative, depth) {
    try {
      if (!directory(join(source, relative), { missing: true })) return;
      const dir = opendirSync(join(source, relative));
      try {
        for (let entry; (entry = dir.readSync());) {
          if (++entries > 4096 || files >= 64) { partial = true; break; }
          const path = join(relative, entry.name);
          if (entry.isDirectory()) {
            if (depth < 12) visit(path, depth + 1);
            else partial = true;
          } else if (entry.isFile() && /\.(?:log|txt|json|jsonl|xml)$/i.test(entry.name)) {
            try {
              const diagnostic = diagnosticTail(join(source, path));
              if (!diagnostic) continue;
              partial ||= diagnostic.partial;
              archive ??= mkdtempSync(join(attempt, 'gate-control-evidence.'));
              const target = join(archive, path);
              directory(dirname(target), { create: true });
              atomicWrite(target, diagnostic.data);
              files++;
            } catch { partial = true; }
          }
        }
      } finally { dir.closeSync(); }
    } catch { partial = true; }
  }
  visit('', 0);
  return `Private hook diagnostics: ${files ? `${files} file(s) in ${basename(archive)}/` : 'none retained'}${partial ? ' (partial or limited)' : ''}.\n`;
}
