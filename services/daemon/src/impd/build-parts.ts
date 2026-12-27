import folders from './generated-parts/folders.json' with { type: 'json' };
import { requireRegisteredParts } from './require-registered-parts';

interface Part {
  readonly name: string;
}

interface PartCore {
  readonly requireOwners: (names: ReadonlySet<string>) => void;
}

export function buildParts(core: PartCore, selection?: 'none'): readonly Part[] {
  if (selection === 'none') {
    core.requireOwners(new Set());

    return [];
  }

  const parts: readonly Part[] = [];

  core.requireOwners(requireRegisteredParts(folders, parts));

  return parts;
}
