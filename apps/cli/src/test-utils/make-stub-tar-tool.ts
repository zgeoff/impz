import { basename, dirname, join } from 'node:path';
import type { TestExecHandler } from '@impz/testing';

// plays `imp-agent tar` with this machine's tar, on a folder that stands for the imp's disk
export function makeStubTarTool(root: string): TestExecHandler {
  return async (run) => {
    const isCreate = run.argv.at(2) === 'create';
    const path = join(root, run.argv.at(-1) ?? '');

    const argv = isCreate
      ? ['tar', '-C', dirname(path), '-c', basename(path)]
      : ['tar', '-C', path, '-xp'];

    const child = Bun.spawn(argv, { stdin: run.stdin, stdout: 'pipe', stderr: 'pipe' });

    const [code] = await Promise.all([
      child.exited,
      writeChunks(child.stdout, run.stdout.write),
      writeChunks(child.stderr, run.stderr.write),
    ]);

    return { code };
  };
}

async function writeChunks(
  stream: ReadableStream<Uint8Array>,
  write: (chunk: Uint8Array) => void,
): Promise<void> {
  for await (const chunk of stream) {
    write(chunk);
  }
}
