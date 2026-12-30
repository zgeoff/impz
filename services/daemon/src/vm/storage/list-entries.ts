import { readdirSync, statSync } from 'node:fs';

// readdir order differs between filesystems, so a sweep sorts to list the same order on each. A
// path that is no folder has no entries, so a stray file in an unnamed folder can't stop a sweep.
export function listEntries(directory: string): string[] {
  const isFolder = statSync(directory, { throwIfNoEntry: false })?.isDirectory() === true;

  return isFolder ? readdirSync(directory).toSorted() : [];
}
