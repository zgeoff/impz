import { isAbsolute, normalize } from 'node:path';
import * as z from 'zod';

// A restore writes each file at its path below a folder of its own, so a path that leads out of the
// tree is refused.
export const TreePathSchema = z
  .string()
  .min(1)
  .refine(
    (path) => !isAbsolute(path) && normalize(path) === path && !path.split('/').includes('..'),
    { error: 'is not a path inside the backup' },
  );
