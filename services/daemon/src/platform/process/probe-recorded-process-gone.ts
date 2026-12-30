export function probeRecordedProcessGone(
  process: Readonly<{ pid: number; startTicks: number }>,
  readStartTicks: (pid: number) => number | null,
): boolean {
  try {
    const current = readStartTicks(process.pid);

    return (
      current === null || (process.startTicks > 0 && current > 0 && current !== process.startTicks)
    );
  } catch {
    // A strict read throws when procfs cannot establish what happened to this PID.
    return false;
  }
}
