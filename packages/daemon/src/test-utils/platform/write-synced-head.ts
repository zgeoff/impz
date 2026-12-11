import { closeSync, fsyncSync, openSync, writeSync } from 'node:fs';

// Writes the text over the start of a file and keeps its length, as a guest's write to its disk
// does. A move refuses a disk whose file is shorter than the length the imp records.
export function writeSyncedHead(path: string, text: string): void {
  const fd = openSync(path, 'r+');

  try {
    writeSync(fd, text, 0);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
