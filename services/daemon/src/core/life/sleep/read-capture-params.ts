import type { JsonValue } from '@bufbuild/protobuf';
import type { ImpRecord } from '../../../platform/db/list-imps';
import type { VmHandle } from '../../../vm/imps-contract/vm-handle';
import { MemoryCaptureParamsSchema } from '../../../vm/runtime/memory-capture-params';
import type { MemoryCaptureParams } from '../../../vm/runtime/memory-capture-params';
import type { VmPlacement } from '../../../vm/runtime/vm-runtime';
import { buildSnapshotIdentity, encodeSnapshotMeta } from '../../../vm/sleep/snapshot-meta';
import type { SnapshotMeta } from '../../../vm/sleep/snapshot-meta';
import { readVmIdentity } from '../../../vm/sleep/vm-identity';
import type { HostIdentity } from '../../../vm/sleep/vm-identity';
import type { ImpPaths } from '../../../vm/storage/build-imp-paths';
import type { SleepMemory } from '../saved-memory/types';

export interface CaptureParamsDeps {
  readonly identity: HostIdentity;
  readonly findPaths: (impId: string) => ImpPaths;
  readonly readBase: SleepMemory['readBase'];
}

export interface MemorySource {
  readonly imp: Pick<ImpRecord, 'id' | 'name' | 'memoryMib' | 'maxMemoryMib'>;
  readonly handle: VmHandle;
  readonly placement: VmPlacement;
  readonly readPluggedMib: () => Promise<number>;
  readonly readRamMib: () => Promise<number | null>;
}

interface CapturePurpose {
  // what asked for the memory, for the events and logs about it
  readonly trigger: string;

  // what another imp needs to wake with the memory; none where no imp wakes with it
  readonly fork?: NonNullable<SnapshotMeta['fork']>;
  readonly guestMetadata?: Readonly<Record<string, JsonValue>>;
}

interface CaptureParams {
  readonly params: MemoryCaptureParams;

  // the most that the memory file takes, before its holes are dug
  readonly roomBytes: number;
}

const MIB = 1024 * 1024;

// What a capture of a running guest's memory stores. It asks the host only, never the guest, so it
// also works for a guest that hangs.
export async function readCaptureParams(
  deps: Readonly<CaptureParamsDeps>,
  source: Readonly<MemorySource>,
  purpose: Readonly<CapturePurpose>,
): Promise<CaptureParams> {
  const imp = source.imp;

  const pluggedMib = await source.readPluggedMib();
  const ramMib = await source.readRamMib();
  const base = await deps.readBase(imp.id);

  const booted = readVmIdentity(deps.findPaths(imp.id));
  const isElasticOnPages = booted?.hugePages === '2M' && imp.maxMemoryMib > imp.memoryMib;

  const encoded = encodeSnapshotMeta(
    {
      ...buildSnapshotIdentity(booted, deps.identity),
      createdAt: 0,
      memoryMib: imp.memoryMib,
      ramMib: ramMib ?? 0,

      // a guest on the pool saves 0 too: its wake charges its maximum where no size is saved
      ...((pluggedMib > 0 || isElasticOnPages) && { pluggedMib }),
      ...(purpose.fork !== undefined && { fork: purpose.fork }),
    },
    purpose.guestMetadata ?? {},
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
      trigger: purpose.trigger,
      meta,
    }),
    roomBytes: (imp.memoryMib + pluggedMib) * MIB,
  };
}
