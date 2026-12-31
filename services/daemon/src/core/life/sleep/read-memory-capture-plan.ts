import { resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { JsonValue } from '@bufbuild/protobuf';
import { GUEST_LINK } from '../../../host-net/leases/guest-link';
import type { ImpRecord } from '../../../platform/db/list-imps';
import type { GuestLink, SlotLease } from '../../../platform/db/slot-lease';
import { buildAgentOutdatedApiError } from '../../../platform/errors/build-not-found-error';
import { ImpdError } from '../../../platform/errors/impd-error';
import { isAgentError } from '../../../vm/agent-client/is-agent-error';
import type { VmHandle } from '../../../vm/imps-contract/vm-handle';
import { MemoryCaptureParamsSchema } from '../../../vm/runtime/memory-capture-params';
import type { MemoryCaptureParams } from '../../../vm/runtime/memory-capture-params';
import type { VmPlacement } from '../../../vm/runtime/vm-runtime';
import { requireFeature } from '../../../vm/sleep/require-feature';
import { buildSnapshotIdentity, encodeSnapshotMeta } from '../../../vm/sleep/snapshot-meta';
import { readVmIdentity } from '../../../vm/sleep/vm-identity';
import type { HostIdentity } from '../../../vm/sleep/vm-identity';
import type { ImpPaths } from '../../../vm/storage/build-imp-paths';
import type { SleepMemory } from '../saved-memory/types';

interface MemoryPlanDeps {
  readonly hasMemoryCapture: boolean;
  readonly identity: HostIdentity;
  readonly findPaths: (impId: string) => ImpPaths;
  readonly readLease: (impId: string) => Promise<SlotLease | null>;
  readonly readBase: SleepMemory['readBase'];
}

interface MemorySource {
  readonly imp: Pick<ImpRecord, 'id' | 'name' | 'memoryMib' | 'maxMemoryMib'>;
  readonly handle: VmHandle;
  readonly placement: VmPlacement;
  readonly readPluggedMib: () => Promise<number>;
  readonly readRamMib: () => Promise<number | null>;
  readonly readSnapshotMetadata: () => Promise<Readonly<Record<string, JsonValue>>>;
}

interface MemoryCapturePlan {
  readonly params: MemoryCaptureParams;

  // the link that the guest has in its memory, which each imp that wakes with it needs
  readonly link: GuestLink;

  // the most that the memory file takes, before its holes are dug
  readonly roomBytes: number;
}

const MIB = 1024 * 1024;

// What a capture of a running guest's memory for another imp needs. Refuses one that no other imp
// could wake with, and leaves the guest alone.
export async function readMemoryCapturePlan(
  deps: Readonly<MemoryPlanDeps>,
  source: Readonly<MemorySource>,
  trigger: string,
): Promise<MemoryCapturePlan> {
  const imp = source.imp;

  if (!deps.hasMemoryCapture) {
    throw new ImpdError('PRECONDITION_FAILED', {
      message:
        'this host does not fork memory: IMP_MEMORY_FORKS is off, or guests run without a jail or a namespace',
    });
  }

  const lease = await deps.readLease(imp.id);

  if (!isSharedLinkLease(lease)) {
    throw new ImpdError('PRECONDITION_FAILED', {
      message: `imp ${imp.name} cannot fork its memory: its guest does not run on an open namespace lease with the shared link; fork its disk instead`,
    });
  }

  const paths = deps.findPaths(imp.id);

  try {
    requireFeature(paths, 'reidentify');
  } catch (error) {
    throw isAgentError(error, 'AGENT_OUTDATED') ? buildAgentOutdatedApiError(error.message) : error;
  }

  const pluggedMib = await source.readPluggedMib();
  const ramMib = await source.readRamMib();
  const snapshotMetadata = await source.readSnapshotMetadata();
  const base = await deps.readBase(imp.id);

  const booted = readVmIdentity(paths);
  const isElasticOnPages = booted?.hugePages === '2M' && imp.maxMemoryMib > imp.memoryMib;

  // The other imp's guest wakes with its own sessions from this boot dropped, so the meta carries
  // none.
  const encoded = encodeSnapshotMeta(
    {
      ...buildSnapshotIdentity(booted, deps.identity),
      createdAt: 0,
      memoryMib: imp.memoryMib,
      ramMib: ramMib ?? 0,

      // a guest on the pool saves 0 too: its wake charges its maximum where no size is saved
      ...((pluggedMib > 0 || isElasticOnPages) && { pluggedMib }),
      fork: {
        machineId: crypto.randomUUID().replaceAll('-', ''),
        sourceDiskPath: resolve(paths.disk),
      },
    },
    snapshotMetadata,
  );

  const { createdAt: _createdAt, ...meta } = encoded;

  return {
    params: MemoryCaptureParamsSchema.parse({
      ...source.placement,
      vmId: source.handle.vmId,
      base:
        base === null
          ? null
          : { artifactId: base.artifact.id, storageKey: base.artifact.storageKey },
      pluggedMib: pluggedMib > 0 ? pluggedMib : null,
      trigger,
      meta,
    }),
    link: lease.link,
    roomBytes: (imp.memoryMib + pluggedMib) * MIB,
  };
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
