import { existsSync, readdirSync } from 'node:fs';

// readdir order differs between filesystems, so a sweep sorts to list the same order on each
export function listEntries(directory: string): string[] {
  return existsSync(directory) ? readdirSync(directory).toSorted() : [];
}
