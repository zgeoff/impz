import type { publicParts } from '@impz/api';
import type { RegisteredPart } from '../api/registered-part';
import folders from './generated-parts/folders.json' with { type: 'json' };
import { requireRegisteredParts } from './require-registered-parts';
import type { Part } from './types';

interface PartCore {
  readonly stopping: AbortSignal;
  readonly checkList: () => void;
  readonly requireOwners: (names: ReadonlySet<string>) => void;
}

export function createParts(core: PartCore, selection?: 'none'): readonly Part[] {
  if (selection === 'none') {
    core.checkList();
    core.requireOwners(new Set());

    return [];
  }

  const parts: readonly RegisteredPart<typeof publicParts, Part>[] = [];

  core.checkList();
  core.requireOwners(requireRegisteredParts(folders, parts));

  return parts;
}
