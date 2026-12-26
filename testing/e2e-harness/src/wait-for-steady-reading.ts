import type { WaitForOptions } from '@zgeoff/testing';
import { waitFor } from './wait-for';

// Waits for a count that is still moving, such as the pool pages a just-woken guest faults in, to
// read the same twice in a row, and resolves with that reading.
export function waitForSteadyReading(
  what: string,
  read: () => Promise<number>,
  options: Readonly<Omit<WaitForOptions, 'label'>> = {},
): Promise<number> {
  const lastRead: { value: number | null } = { value: null };

  return waitFor(
    `${what} to stop moving`,
    async () => {
      const value = await read();

      const previous = lastRead.value;

      lastRead.value = value;

      if (value !== previous) {
        throw new Error(`read ${String(value)}, after ${String(previous ?? 'no reading')}`);
      }

      return value;
    },
    options,
  );
}
