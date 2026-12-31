import { toSettledResult } from '@zgeoff/std';

type TaskResults<Tasks extends readonly (() => unknown)[]> = {
  -readonly [Index in keyof Tasks]: Awaited<ReturnType<Tasks[Index]>>;
};

// Promise.all rejects while the other tasks still run, so cleanup could miss a resource a sibling
// makes later. A journey timeout would hide a held failure, so each one prints as it comes.
export async function runSettled<const Tasks extends readonly (() => unknown)[]>(
  tasks: Tasks,
): Promise<TaskResults<Tasks>>;

export async function runSettled(tasks: readonly (() => unknown)[]): Promise<unknown[]> {
  const results = await Promise.all(
    tasks.map(async (task) => {
      const result = await toSettledResult(Promise.try(task));

      if (result.status === 'rejected') {
        console.error(
          `    a parallel step failed, waiting for the others: ${String(result.reason)}`,
        );
      }

      return result;
    }),
  );

  const failures = results.flatMap((result) =>
    result.status === 'rejected' ? [result.reason] : [],
  );

  if (failures.length === 1) {
    throw failures[0];
  }

  if (failures.length > 1) {
    throw new AggregateError(failures, `${String(failures.length)} parallel steps failed`);
  }

  return results.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : []));
}
