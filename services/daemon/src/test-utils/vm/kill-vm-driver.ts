import { join } from 'node:path';
import invariant from 'tiny-invariant';
import type { VM_CALLS } from './vm-calls';

export async function killVmDriver(
  directory: string,
  kernel: string,
  call: keyof typeof VM_CALLS,
  moment: 'before' | 'after' | 'spawned' | 'recorded' | 'resumed',
) {
  const child = Bun.spawn(
    [process.execPath, join(import.meta.dir, 'run-vm-cut.ts'), directory, kernel, call, moment],
    { stdout: 'ignore', stderr: 'pipe' },
  );

  const error = await new Response(child.stderr).text();

  await child.exited;

  invariant(child.signalCode === 'SIGKILL', error);
}
