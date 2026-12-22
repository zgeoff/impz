const HOLD_MS = 60_000;

// Settles on the first SIGTERM or SIGINT, the signals a run's stop sends the app's group.
export async function waitForStop(): Promise<void> {
  const stopped = Promise.withResolvers<void>();

  // Bun ends a process that waits on a signal alone, with exit code 13.
  const hold = setInterval(() => {}, HOLD_MS);

  process.once('SIGTERM', stopped.resolve);
  process.once('SIGINT', stopped.resolve);

  await stopped.promise;

  process.off('SIGTERM', stopped.resolve);
  process.off('SIGINT', stopped.resolve);

  clearInterval(hold);
}
