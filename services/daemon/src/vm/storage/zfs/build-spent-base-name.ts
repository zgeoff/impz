import type { ZfsEntry } from './zfs-commands';

// The name of a `@base` whose own files are gone, and that only their clones still need. No other
// snapshot has it, so it can move to any dataset.
export function buildSpentBaseName(base: Readonly<Pick<ZfsEntry, 'name' | 'guid'>>): string {
  return `${base.name}-${base.guid}`;
}
