// The work's result, or null when the signal aborts first. The work never starts after an abort,
// and one that an abort cuts off runs on unobserved.
export async function raceAbort<T>(
  start: () => Promise<T>,
  signal: AbortSignal,
): Promise<T | null> {
  if (signal.aborted) {
    return null;
  }

  const aborted = Promise.withResolvers<null>();

  const onAbort = (): void => {
    aborted.resolve(null);
  };

  signal.addEventListener('abort', onAbort, { once: true });

  const work = start();

  try {
    return await Promise.race([work, aborted.promise]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}
