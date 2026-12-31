// Promise.all rejects at the first failure while the other tasks still run, so a test's cleanup
// could check for a resource before a sibling task makes it. This waits for every task first.
export async function runSettled<const Tasks extends readonly unknown[]>(tasks: Tasks) {
  await Promise.allSettled(tasks);

  return Promise.all(tasks);
}
