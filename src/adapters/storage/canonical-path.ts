import fs from 'node:fs';
import path from 'node:path';

export function canonicalPath(target: string): string {
  const resolved = path.resolve(target);
  let candidate = resolved;
  for (;;) {
    try {
      fs.lstatSync(candidate);
      return path.resolve(fs.realpathSync.native(candidate), path.relative(candidate, resolved));
    } catch (error) {
      const parent = path.dirname(candidate);
      if (parent === candidate || (error as NodeJS.ErrnoException).code !== 'ENOENT' ||
          fs.lstatSync(candidate, { throwIfNoEntry: false })) throw error;
      candidate = parent;
    }
  }
}
