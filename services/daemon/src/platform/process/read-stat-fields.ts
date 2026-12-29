import { readFileSync, readdirSync } from 'node:fs';

export function readStatFields(pid: number, procRoot = '/proc', strict = false): string[] | null {
  try {
    const stat = readFileSync(`${procRoot}/${String(pid)}/stat`, 'utf8');

    // the command name in /proc/<pid>/stat may hold spaces and parentheses
    return stat
      .slice(stat.lastIndexOf(')') + 2)
      .trimEnd()
      .split(' ');
  } catch (error) {
    if (strict && !isMissingProcessError(error)) {
      throw error;
    }

    return null;
  }
}

// the process's start time in ticks since boot: field 22 of /proc stat
export function readStartTicks(pid: number, procRoot = '/proc', strict = false): number | null {
  const fields = readStatFields(pid, procRoot, strict);

  if (fields === null || (strict && (fields[0] === 'Z' || fields[0] === 'X'))) {
    return null;
  }

  const ticks = Number(fields[19]);

  if (strict && !Number.isSafeInteger(ticks)) {
    throw new Error(`Cannot read start time for VM process ${String(pid)}`);
  }

  return Number.isSafeInteger(ticks) ? ticks : null;
}

export function isMissingProcessError(error: unknown): boolean {
  return (
    error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ESRCH')
  );
}

export function listPids(procRoot = '/proc'): number[] {
  return readdirSync(procRoot)
    .filter((entry) => /^\d+$/v.test(entry))
    .map(Number);
}

export function stopPid(pid: number, signal: NodeJS.Signals = 'SIGKILL'): boolean {
  try {
    return process.kill(pid, signal);
  } catch {
    return false;
  }
}
