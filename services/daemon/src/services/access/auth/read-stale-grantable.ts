import type { GrantableSecret } from '../../../api/types';
import type { ReadGeneration } from './types';

// The names whose secret was rebound or deleted since the token was given them.
export async function readStaleGrantable(
  readGeneration: ReadGeneration,
  grantable: readonly GrantableSecret[],
): Promise<string[]> {
  const stale: string[] = [];

  for (const entry of grantable) {
    const current = await readGeneration(entry.name);

    if (current !== entry.generation) {
      stale.push(entry.name);
    }
  }

  return stale;
}
