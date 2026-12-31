import { posix } from 'node:path';
import { buildRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';

export function normalizeDockerfilePath(path: string | undefined): string | Refused {
  const normalized = posix.normalize(path ?? 'Dockerfile');

  if (
    normalized.startsWith('/') ||
    normalized === '..' ||
    normalized.startsWith('../') ||
    normalized === '.' ||
    normalized.endsWith('/')
  ) {
    return buildRefused(
      'BAD_REQUEST',
      `the Dockerfile path ${JSON.stringify(path)} is not a file inside the build context`,
    );
  }

  return normalized;
}
