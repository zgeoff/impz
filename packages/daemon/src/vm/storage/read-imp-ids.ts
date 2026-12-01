import { readdirSync } from 'node:fs';
import { buildImpsDir } from './build-imp-paths';

// A fresh host has no imps directory until its first imp, and then no imp has an ID.
export function readImpIds(dataDir: string): string[] {
  try {
    return readdirSync(buildImpsDir(dataDir));
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return [];
    }

    throw error;
  }
}
