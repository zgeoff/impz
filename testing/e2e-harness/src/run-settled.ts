import { toSettledResult } from '@zgeoff/std';

// Promise.all rejects at the first failure while the other tasks still run, so a test's cleanup
// could check for a resource before a sibling task makes it. This waits for every task first, then
// rejects with the failure that came first in time.
export async function runSettled<const Tasks extends readonly unknown[]>(
  tasks: Tasks,
): Promise<{ -readonly [Index in keyof Tasks]: Awaited<Tasks[Index]> }> {
  const failures: unknown[] = [];

  await Promise.all(
    tasks.map(async (task) => {
      const result = await toSettledResult(Promise.resolve(task));

      if (result.status === 'rejected') {
        failures.push(result.reason);
      }
    }),
  );

  if (failures.length > 0) {
    throw failures[0];
  }

  return Promise.all(tasks);
}
