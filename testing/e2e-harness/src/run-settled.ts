import { toSettledResult } from '@zgeoff/std';

type TaskResults<Tasks extends readonly (() => unknown)[]> = {
  -readonly [Index in keyof Tasks]: Awaited<ReturnType<Tasks[Index]>>;
};

// Promise.all alone rejects while the other tasks still run, so cleanup could miss a resource a
// sibling makes later. A journey timeout would hide a failure held until then, so print it now.
export async function runSettled<const Tasks extends readonly (() => unknown)[]>(
  tasks: Tasks,
): Promise<TaskResults<Tasks>>;

export async function runSettled(tasks: readonly (() => unknown)[]): Promise<unknown[]> {
  const running = tasks.map((task) => Promise.try(task));

  const outcome = await toSettledResult(Promise.all(running));

  if (outcome.status === 'fulfilled') {
    return outcome.value;
  }

  console.error(`    a parallel step failed, waiting for the others: ${String(outcome.reason)}`);

  await Promise.allSettled(running);

  throw outcome.reason;
}
