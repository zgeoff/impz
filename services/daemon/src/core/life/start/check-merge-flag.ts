import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import type { HostResources } from '../../../vm/host/host-resources';
import type { VmHandle } from '../../drivers/vm/vm-handle';

export interface MergeFlags {
  readonly recordLost: (id: string) => void;
  readonly clearLost: (id: string) => void;
  readonly isLost: (id: string) => boolean;
}

export function createMergeFlags(): MergeFlags {
  const lost = new Set<string>();

  return {
    recordLost: (id) => {
      lost.add(id);
    },
    clearLost: (id) => {
      lost.delete(id);
    },
    isLost: (id) => lost.has(id),
  };
}

interface MergeContext {
  // ksm is null when the host merges no guest's pages
  readonly config: { readonly ksm: object | null };
  readonly host: Pick<HostResources, 'ksm'>;
  readonly mergeFlags: Pick<MergeFlags, 'clearLost' | 'recordLost'>;
}

// Before Linux 6.19 (590c03ca6a3f), ksmd can clear the merge flag during the exec.
export async function checkMergeFlag(
  context: MergeContext,
  imp: Readonly<{ id: string; name: string }>,
  handle: VmHandle,
): Promise<void> {
  if (context.config.ksm === null || context.host.ksm === null) {
    return;
  }

  const mergeable = await context.host.ksm.checkGuestMerge(handle);

  if (mergeable === null) {
    getImpdLogger('imps')
      .with({ imp: imp.name })
      .warning('cannot read whether KSM may merge its guest memory');

    return;
  }

  if (!mergeable) {
    context.mergeFlags.recordLost(imp.id);

    getImpdLogger('imps')
      .with({ imp: imp.name })
      .warning('KSM cannot merge its guest memory (no merge flag after the exec)');

    return;
  }

  context.mergeFlags.clearLost(imp.id);
}

export async function checkAdoptedMergeFlag(
  context: MergeContext,
  imp: Readonly<{ id: string; name: string }>,
  handle: VmHandle,
): Promise<void> {
  if (context.config.ksm !== null) {
    await checkMergeFlag(context, imp, handle);

    return;
  }

  if (context.host.ksm === null) {
    return;
  }

  if ((await context.host.ksm.checkGuestMerge(handle)) === true) {
    getImpdLogger('imps')
      .with({ imp: imp.name })
      .info('its VM keeps the KSM merge flag with IMP_KSM off, until the imp restarts');
  }
}
