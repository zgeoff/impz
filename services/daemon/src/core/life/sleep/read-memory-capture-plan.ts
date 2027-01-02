import { resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { JsonValue } from '@bufbuild/protobuf';
import { isAgentError } from '../../../vm/agent-client/is-agent-error';
import { requireFeature } from '../../../vm/sleep/require-feature';
import type { MemoryCaptureParams } from '../../capture/memory-capture-params';
import { GUEST_LINK } from '../../drivers/network/guest-link';
import type { GuestLink, SlotLease } from '../../drivers/network/slot-lease';
import { RefusalError } from '../../errors/refusal-error';
import { buildRefused } from '../../tables/refused';
import { readCaptureParams } from './read-capture-params';
import type { CaptureParamsDeps, MemorySource } from './read-capture-params';

interface MemoryPlanDeps extends CaptureParamsDeps {
  readonly hasMemoryCapture: boolean;
  readonly readLease: (impId: string) => Promise<SlotLease | null>;
}

interface ForkSource extends MemorySource {
  readonly readSnapshotMetadata: () => Promise<Readonly<Record<string, JsonValue>>>;
}

interface MemoryCapturePlan {
  readonly params: MemoryCaptureParams;

  // the link that the guest has in its memory, which each imp that wakes with it needs
  readonly link: GuestLink;

  // the most that the memory file takes, before its holes are dug
  readonly roomBytes: number;
}

// What a capture of a running guest's memory for another imp needs. Refuses one that no other imp
// could wake with, and leaves the guest alone.
export async function readMemoryCapturePlan(
  deps: Readonly<MemoryPlanDeps>,
  source: Readonly<ForkSource>,
  trigger: string,
): Promise<MemoryCapturePlan> {
  const imp = source.imp;

  if (!deps.hasMemoryCapture) {
    throw new RefusalError(
      buildRefused(
        'PRECONDITION_FAILED',
        'this host does not fork memory: IMP_MEMORY_FORKS is off, or guests run without a jail or a namespace',
      ),
    );
  }

  const lease = await deps.readLease(imp.id);

  if (!isSharedLinkLease(lease)) {
    throw new RefusalError(
      buildRefused(
        'PRECONDITION_FAILED',
        `imp ${imp.name} cannot fork its memory: its guest does not run on an open namespace lease with the shared link; fork its disk instead`,
      ),
    );
  }

  const paths = deps.findPaths(imp.id);

  try {
    requireFeature(paths, 'reidentify');
  } catch (error) {
    throw isAgentError(error, 'AGENT_OUTDATED')
      ? new RefusalError(buildRefused('AGENT_OUTDATED', error.message))
      : error;
  }

  const guestMetadata = await source.readSnapshotMetadata();

  // The other imp's guest wakes with its own sessions from this boot dropped, so the meta carries
  // none.
  const captured = await readCaptureParams(deps, source, {
    trigger,
    fork: {
      machineId: crypto.randomUUID().replaceAll('-', ''),
      sourceDiskPath: resolve(paths.disk),
    },
    guestMetadata,
  });

  return { ...captured, link: lease.link };
}

// The guest keeps its link in the other imp, so that imp's first wake attaches to a lease whose
// link is the one in the memory.
function isSharedLinkLease(lease: Readonly<SlotLease> | null): lease is SlotLease {
  if (lease === null || lease.state !== 'open' || lease.attachment.kind !== 'netns') {
    return false;
  }

  const link = lease.link;

  return (
    isDeepStrictEqual(link, GUEST_LINK) ||
    isDeepStrictEqual(link, { ...GUEST_LINK, ip6: null, gateway6: null })
  );
}
