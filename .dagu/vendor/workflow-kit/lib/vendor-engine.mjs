import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { payloadDigest } from './distribution.mjs';
import { publicationRelease } from './kit-admission.mjs';
import { directory, EXIT, KitError, lstat, requireThat, run } from './runtime.mjs';

const unavailable = 'Frozen workflow-kit updater is missing, incompatible, or could not be verified';
const required = ['cli.mjs', 'bin/pi', 'lib/kit-admission.mjs', 'lib/vendor.mjs', 'lib/dagu-gate.mjs'];

export function vendorEngineRelease(upgrade) {
  try {
    const release = publicationRelease(upgrade.source, upgrade.publication);
    // v1 supports the workflow-kit's published runtime contract. Unknown
    // compatibility declarations require an adapter update, not a guess.
    requireThat(release.compatibility.os === process.platform && release.compatibility.node === '>=26 <27' &&
      process.versions.node.split('.')[0] === '26' && `a4s@${release.sha}` === upgrade.version &&
      required.every(path => release.files.some(file => file.path === path)) &&
      ['cli.mjs', 'bin/pi'].every(path => release.files.some(file => file.path === path && file.mode === 0o755)), unavailable);
    return release;
  } catch (cause) { throw new KitError(EXIT.transient, unavailable, { cause }); }
}

function engineRoot(c, digest) {
  requireThat(typeof digest === 'string' && /^[a-f0-9]{64}$/.test(digest), unavailable, EXIT.transient);
  return join(c.runState, 'kit-engines', digest);
}

export function vendorEngineCli(c, upgrade) {
  try {
    const root = engineRoot(c, upgrade.engineDigest);
    directory(root);
    const files = [];
    function walk(dir, prefix = '') {
      for (const name of readdirSync(dir)) {
        const file = join(dir, name);
        const path = `${prefix}${name}`;
        const stat = lstat(file);
        if (stat.isDirectory()) walk(file, `${path}/`);
        else {
          requireThat(stat.isFile(), unavailable);
          files.push({ path, bytes: readFileSync(file), mode: stat.mode & 0o7777 });
        }
      }
    }
    walk(root);
    requireThat(payloadDigest(files) === upgrade.engineDigest, unavailable);
    return join(root, 'cli.mjs');
  } catch (cause) { throw new KitError(EXIT.transient, unavailable, { cause }); }
}

// Keep the lane's existing census/holds, then independently recheck the v1
// grant and exact publication using the retained release's admission module.
export function verifyVendorAdmission(c, upgrade, staging, cli = vendorEngineCli(c, upgrade)) {
  const admission = pathToFileURL(join(dirname(cli), 'lib/kit-admission.mjs')).href;
  const script = `import { upgradeAdmission } from ${JSON.stringify(admission)};
const [dir, repo, issue, publication, source, version] = process.argv.slice(1);
const release = upgradeAdmission(dir, repo, issue, 'Workflow-kit publication: ' + publication).release;
if (release?.source !== source || release?.publication !== publication || release?.version !== version) process.exitCode = 75;`;
  const result = run(process.execPath, ['--input-type=module', '--eval', script, '--', staging, c.config.repo,
    c.issue, upgrade.publication, upgrade.source, upgrade.version], { cwd: dirname(cli), stdio: ['ignore', 'pipe', 'pipe'] });
  requireThat(result.status === 0, 'Frozen workflow-kit admission could not verify the reserved publication', EXIT.transient);
}

// Called once under the state lock, before publishing a reservation. A retry
// with a reservation must verify the existing bytes rather than extract again.
export function bindVendorEngine(c, upgrade, staging) {
  const { files, digest } = vendorEngineRelease(upgrade);
  const bound = { ...upgrade, engineDigest: digest };
  try {
    const root = engineRoot(c, digest);
    directory(dirname(root), { create: true });
    if (!lstat(root)) {
      const stage = mkdtempSync(join(dirname(root), '.extract-'));
      try {
        for (const { path, bytes, mode } of files) {
          const output = join(stage, path);
          mkdirSync(dirname(output), { recursive: true, mode: 0o700 });
          writeFileSync(output, bytes, { mode, flag: 'wx' });
          chmodSync(output, mode);
        }
        renameSync(stage, root);
      } finally { rmSync(stage, { recursive: true, force: true }); }
    }
    const cli = vendorEngineCli(c, bound);
    const probe = run(process.execPath, [cli, 'select', '--kit-upgrade-version'],
      { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
    requireThat(probe.status === 0 && probe.stdout.toString() === '1\n', unavailable);
    verifyVendorAdmission(c, bound, staging, cli);
    return bound;
  } catch (cause) { throw new KitError(EXIT.transient, unavailable, { cause }); }
}
