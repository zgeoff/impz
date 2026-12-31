import type { EngineRun, GuestExec } from '../types';

export function toEngineRun(exec: GuestExec): EngineRun {
  return (argv, signal) => exec(argv, { signal });
}
