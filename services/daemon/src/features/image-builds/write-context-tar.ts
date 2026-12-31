import { open } from 'node:fs/promises';
import { writeLocalEntries } from '@impz/local-tar';
import type { LocalEntry } from '@impz/local-tar';
import type { Log } from '../../core/tables/types';

const NO_PROGRESS = { add: () => {} };

interface ContextTarOptions {
  readonly signal: AbortSignal;
  readonly log: Pick<Log, 'warn'>;
}

export async function writeContextTar(
  entries: readonly LocalEntry[],
  path: string,
  options: Readonly<ContextTarOptions>,
): Promise<void> {
  const file = await open(path, 'wx', 0o600);

  try {
    await writeLocalEntries(
      entries,
      async (chunk) => {
        options.signal.throwIfAborted();

        await file.write(chunk);
      },
      NO_PROGRESS,
      (text) => {
        options.log.warn('image build context: {text}', { text });
      },
    );
  } finally {
    await file.close();
  }
}
