interface BenchChild {
  readonly stdin: { end: () => unknown };
  readonly exited: Promise<number>;
  readonly kill: () => void;
}

// Closes the child's stdin so that it runs its own cleanup, which removes what it made outside the
// run's folder, then waits for it to exit. A child that is still running after the grace period is
// killed, including when closing its stdin never settles or fails.
export async function stopBenchChild(child: BenchChild, graceMs: number): Promise<void> {
  const timer = setTimeout(() => {
    child.kill();
  }, graceMs);

  try {
    try {
      await Promise.race([Promise.resolve(child.stdin.end()), child.exited]);
    } catch {
      // a failed close leaves the grace timer to kill the child
    }

    await child.exited;
  } finally {
    clearTimeout(timer);
  }
}
