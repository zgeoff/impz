import { join } from 'node:path';

// runs the log writer in a process of its own, which kills itself at that write, from 1
export async function killLogWriter(directory: string, output: string, stopAt: number) {
  const child = Bun.spawn(
    [
      process.execPath,
      join(import.meta.dir, 'run-log-writer.ts'),
      directory,
      output,
      String(stopAt),
    ],
    { stdout: 'pipe', stderr: 'inherit' },
  );

  const printed = await new Response(child.stdout).text();

  await child.exited;

  return {
    signal: child.signalCode,

    // the end of the last count that the writer waited for
    counted: Number(/.*counted (?<end>\d+)/su.exec(printed)?.groups?.['end'] ?? 0),
    writes: Number(/writes (?<count>\d+)/u.exec(printed)?.groups?.['count'] ?? 0),
  };
}
