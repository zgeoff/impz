import { toSettledResult } from '@zgeoff/std';
import type { Clock } from '@zgeoff/std';
import { getImpdLogger } from './get-impd-logger';
import { requireAnswer } from './require-answer';

interface Share<T> {
  readonly name: string;
  readonly read: () => Promise<T>;
}

export async function readShares<T>(
  clock: Pick<Clock, 'now' | 'schedule'>,
  readers: readonly Share<T>[],
) {
  const shares = await Promise.all(
    readers.map(async (reader) => {
      const name = reader.name;

      const result = await toSettledResult(requireAnswer(clock, name, reader.read));

      if (result.status === 'rejected') {
        getImpdLogger('api').warning('Could not read the answer from {name}: {error}', {
          name,
          error: result.reason,
        });

        return { missing: name };
      }

      return { value: result.value };
    }),
  );

  const missing: string[] = [];
  const values: T[] = [];

  for (const share of shares) {
    if (share.missing === undefined) {
      values.push(share.value);
    } else {
      missing.push(share.missing);
    }
  }

  return { values, missing };
}
