import { statfsSync } from 'node:fs';

/** An unreadable disk does not hold dispatch, but cannot confirm recovery. */
export function probeDisks(floorGiB, statfs = statfsSync) {
  if (!(floorGiB > 0)) throw new Error(`invalid disk floor: ${floorGiB}`);
  const low = [];
  let complete = true;
  // Check the filesystems behind scratch and the toolchain, even if mounted separately.
  for (const path of ['/var/tmp', '/nix/store']) {
    try {
      const { bavail, bsize } = statfs(path);
      const free = bavail * bsize / 2 ** 30;
      if (free < floorGiB) low.push(`${path} has ${Math.floor(free * 10) / 10} GiB free`);
    } catch (error) {
      console.error(`warn dispatch: cannot check ${path}: ${error.message}`);
      complete = false;
    }
  }
  return { low, complete };
}

export function diskFloor(floor) {
  const { low, complete } = probeDisks(Number(floor));
  const hold = low.length ? `${low.join(', ')}; dispatch needs ${floor} GiB` : '';
  if (hold) console.error(`hold dispatch: ${hold}`);
  return { disk: hold || 'ok', episode: hold ? 'held' : complete ? 'recovered' : 'unknown' };
}
