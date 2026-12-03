import { readdirSync } from 'node:fs';
import { buildImpPaths, buildImpsDir } from './build-imp-paths';
import { buildImpVmPaths } from './vm-paths';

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

// The imp whose run directory holds the API socket, or null for any other path.
export function readSocketImpId(dataDir: string, apiSocket: string): string | null {
  const prefix = `${buildImpsDir(dataDir)}/`;

  if (!apiSocket.startsWith(prefix)) {
    return null;
  }

  const [id = ''] = apiSocket.slice(prefix.length).split('/');

  return id !== '' && buildImpVmPaths(buildImpPaths(dataDir, id)).apiSocket === apiSocket
    ? id
    : null;
}
