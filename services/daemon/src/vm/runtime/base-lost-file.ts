import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

// The marker of a sleep whose snapshot failed late: it may have cleared the dirty page log, so a
// diff on the memory that the guest woke from would miss pages. The marker names that memory by
// its artifact, so it lapses on its own once a sleep commits a newer one.
export const baseLostFile = {
  buildPath: (snapshotDir: string): string => `${snapshotDir}/mem.base-lost`,
  write: (snapshotDir: string, artifactId: string): void => {
    mkdirSync(snapshotDir, { recursive: true });
    writeFileSync(baseLostFile.buildPath(snapshotDir), artifactId);
  },
  probe: (snapshotDir: string, artifactId: string): boolean => {
    try {
      return readFileSync(baseLostFile.buildPath(snapshotDir), 'utf8') === artifactId;
    } catch {
      return false;
    }
  },
  remove: (snapshotDir: string): void => {
    rmSync(baseLostFile.buildPath(snapshotDir), { force: true });
  },
};
