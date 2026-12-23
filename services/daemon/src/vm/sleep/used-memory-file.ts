import { existsSync, rmSync, writeFileSync } from 'node:fs';

// Marks a sleep memory that a guest resumed from, in a file beside it. The database says the same by
// the memory's missing `sleep` tag, but a database restored from an older copy has the tag back,
// and a wake from that memory would run it over a disk that the guest has written since.
export const usedMemoryFile = {
  buildPath: (memFile: string): string => `${memFile}.used`,
  write: (memFile: string): void => {
    writeFileSync(usedMemoryFile.buildPath(memFile), '');
  },
  probe: (memFile: string): boolean => existsSync(usedMemoryFile.buildPath(memFile)),
  remove: (memFile: string): void => {
    rmSync(usedMemoryFile.buildPath(memFile), { force: true });
  },
};
