import type { ColdBootCause } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import { writeVmIdentity } from '../../../vm/sleep/vm-identity';
import type { HostIdentity } from '../../../vm/sleep/vm-identity';
import type { ImpPaths } from '../../../vm/storage/build-imp-paths';
import type { RunningVm } from '../../drivers/vm/types';
import type { ObservedImpFact } from '../../state/types';
import type { HeldRecord } from '../../turns/types';
import type { Fallback } from '../load/types';
import type { BootIdentity } from './boot-identity-schema';
import { readBootIdentity } from './read-boot-identity';

export interface ColdBootRecord {
  readonly cause: Exclude<ColdBootCause, 'recovery' | 'unknown'>;
  readonly reason: string | null;
  readonly fallback: Fallback | null;
}

interface BootContext {
  readonly identity: HostIdentity;
  readonly findPaths: (id: string) => ImpPaths;
}

export function writeBootIdentity(
  imp: HeldRecord,
  context: BootContext,
  vm: RunningVm,
  boot: Readonly<ColdBootRecord>,
): ObservedImpFact {
  const cause = boot.cause;
  const reason = boot.reason;
  const fallback = boot.fallback;
  const paths = context.findPaths(imp.id);

  writeIdentity(imp, paths, {
    ...context.identity,
    agentVersion: vm.agentVersion,
    bootReason: reason,
    ...(fallback !== null && { fallback }),
    ...(vm.hugePages !== 'None' && { hugePages: vm.hugePages }),
  });

  return {
    kind: 'running',
    how: 'booted',
    cause,
    bootID: vm.bootId ?? null,
    identityReset: vm.identityReset === 'ok',
    detail: {
      durationMs: countStepsMs(vm.timings),
      steps: vm.timings,
      ...(reason !== null && { coldBootReason: reason }),
      ...(fallback !== null && { fallback }),
      ...(vm.restoredFrom !== undefined && { restoredFrom: vm.restoredFrom }),
    },
    vmID: vm.handle.vmId,
    firecrackerVersion: vm.firecrackerVersion,
  };
}

// Writes what `change` returns in place of the identity that the last boot left. It writes nothing
// for an imp with no identity, or when `change` returns null.
export async function updateBootIdentity(
  imp: HeldRecord,
  paths: ImpPaths,
  change: (booted: BootIdentity) => BootIdentity | null,
): Promise<void> {
  const booted = await readBootIdentity(paths);

  const changed = booted === null ? null : change(booted);

  if (changed !== null) {
    writeIdentity(imp, paths, changed);
  }
}

function writeIdentity(imp: HeldRecord, paths: ImpPaths, identity: BootIdentity): void {
  try {
    writeVmIdentity(paths, identity);
  } catch (error) {
    getImpdLogger('imps')
      .with({ imp: imp.name })
      .warning('could not write vm.json: {error}', { error: getErrorMessage(error) });
  }
}

function countStepsMs(timings: Readonly<Record<string, number>>): number {
  return Object.values(timings).reduce((total, durationMs) => total + durationMs, 0);
}
