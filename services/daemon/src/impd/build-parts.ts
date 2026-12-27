import type { RegisteredPart } from '../api/registered-part';
import type { ApiPart } from '../api/types';
import folders from './generated-parts/folders.json' with { type: 'json' };
import { requireRegisteredParts } from './require-registered-parts';

interface PartCore {
  readonly requireOwners: (names: ReadonlySet<string>) => void;
}

export function buildParts(core: PartCore, selection?: 'none'): readonly ApiPart[] {
  if (selection === 'none') {
    core.requireOwners(new Set());

    return [];
  }

  const parts: readonly RegisteredPart[] = [];

  core.requireOwners(requireRegisteredParts(folders, parts));

  return parts;
}
