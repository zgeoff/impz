import { existsSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { writeFileDurably, writeToDisk } from '../../platform/process/write-file-durably';

// Marks, in a file beside it, a sleep memory that its imp has run past. The database says the same by
// the memory's missing `sleep` tag, but a database restored from an older copy has the tag back,
// and a wake from that memory would run it over a disk that a guest has written since.
export const usedMemoryFile = {
  buildPath: (memFile: string): string => `${memFile}.used`,
  write: (memFile: string): void => {
    writeFileDurably(usedMemoryFile.buildPath(memFile), '');
  },
  probe: (memFile: string): boolean => existsSync(usedMemoryFile.buildPath(memFile)),
  remove: (memFile: string): void => {
    rmSync(usedMemoryFile.buildPath(memFile), { force: true });
    writeToDisk([dirname(memFile)]);
  },
};
