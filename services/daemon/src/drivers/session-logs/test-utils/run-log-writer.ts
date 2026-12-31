// Writes a log, and kills its own process at one write to the log's folder, from 1. A write of bytes
// that it stops at reaches the file in part. Each line that it prints is a count that is on disk,
// or the number of writes at the end. Arguments: <directory> <output> <the write to stop at>.
import { mock } from 'bun:test';
import fs from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import files from 'node:fs/promises';
import invariant from 'tiny-invariant';
import { getGenerationBounds } from '../../../features/sessions/logs/get-generation-bounds';
import type { GenerationLog } from '../../../features/sessions/types';

const [directory = '', output = '', stop] = process.argv.slice(2);
const stopAt = Number(stop);

invariant(directory !== '' && output !== '');

const syncFiles = { ...fs };
const asyncFiles = { ...files };
const writes = { count: 0 };

await mock.module('node:fs', () => ({
  ...syncFiles,
  rmSync: (path: string, options: fs.RmOptions) => {
    if (syncFiles.existsSync(path)) {
      stopAtWrite();
    }

    syncFiles.rmSync(path, options);
  },
}));

await mock.module('node:fs/promises', () => ({
  ...asyncFiles,
  mkdir: stopBefore(asyncFiles.mkdir),
  truncate: stopBefore(asyncFiles.truncate),
  rename: stopBefore(asyncFiles.rename),
  unlink: stopBeforeRemoval(asyncFiles.unlink),
  rm: stopBeforeRemoval((path) => asyncFiles.rm(path, { force: true })),
  open: async (path: string, flags: string | number, mode?: number) => {
    if (flags !== 'r') {
      stopAtWrite();
    }

    const file = await asyncFiles.open(path, flags, mode);

    return stopInWrites(file);
  },
}));

// reads the modules above, so it loads after them
const helper = await import('./open-test-log');
const first = await helper.openTestLog(directory);

await append(first, 5);
await commit(first);

// fills the first segment, then leaves bytes in the next one that no count includes
await append(first, 3);
await commit(first);
await append(first, 6);

first.abandon();

// cuts the log back to its count, as the next impd does
const second = await helper.openTestLog(directory);

await append(second, 12);
await commit(second);
await append(second, 3);

second.abandon();

const third = await helper.openTestLog(directory);

// passes the bound, so the oldest segments go
await append(third, output.length);
await commit(third);

await third.finish({ end: output.length, exitCode: 0 });

syncFiles.writeSync(1, `writes ${String(writes.count)}\n`);

async function append(log: GenerationLog, bytes: number): Promise<void> {
  const end = getGenerationBounds(log.readMeta()).logEnd;
  const next = output.slice(end, end + bytes);

  await log.append(new TextEncoder().encode(next));
}

async function commit(log: GenerationLog): Promise<void> {
  await log.commit();

  const end = getGenerationBounds(log.readMeta()).logEnd;

  syncFiles.writeSync(1, `counted ${String(end)}\n`);
}

function stopAtWrite(): void {
  writes.count += 1;

  if (writes.count === stopAt) {
    process.kill(process.pid, 'SIGKILL');
  }
}

function stopBefore<A extends readonly unknown[], T>(run: (...args: A) => Promise<T>) {
  return (...args: A): Promise<T> => {
    stopAtWrite();

    return run(...args);
  };
}

// a removal of a file that isn't there changes nothing, so it is no write
function stopBeforeRemoval(run: (path: string) => Promise<void>) {
  return (path: string): Promise<void> => {
    if (syncFiles.existsSync(path)) {
      stopAtWrite();
    }

    return run(path);
  };
}

function stopInWrites(file: FileHandle): FileHandle {
  const write = file.write.bind(file);
  const writeFile = file.writeFile.bind(file);

  return Object.assign(file, {
    write: async (data: Uint8Array, offset: number, length: number, position: number) => {
      if (writes.count + 1 === stopAt) {
        await write(data, offset, Math.floor(length / 2), position);
      }

      stopAtWrite();

      return write(data, offset, length, position);
    },
    writeFile: async (text: string) => {
      if (writes.count + 1 === stopAt) {
        await writeFile(text.slice(0, Math.floor(text.length / 2)));
      }

      stopAtWrite();

      await writeFile(text);
    },
  });
}
