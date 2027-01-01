import type { Refused } from '../../../core/tables/refused';
import { buildConflictRefusal } from '../build-conflict-refusal';
import type { ReadGeneration } from './types';

export async function checkGenerations(
  readGeneration: ReadGeneration,
  generations: Readonly<Record<string, string>>,
): Promise<Refused | null> {
  for (const [name, generation] of Object.entries(generations)) {
    const current = await readGeneration(name);

    if (current !== generation) {
      return buildConflictRefusal(
        'secret',
        name,
        `secret ${name} was rebound or deleted since its generation was read`,
      );
    }
  }

  return null;
}
