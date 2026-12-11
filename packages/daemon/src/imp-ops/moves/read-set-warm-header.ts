import invariant from 'tiny-invariant';
import { buildHostTapLink } from '../../host-net/leases/build-host-tap-link';
import { deriveSlotAddress } from '../../host-net/net/derive-slot-address';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import type { SetMoveStartParts } from './create-set-move-start';
import type { MoveHeader } from './move-header';
import { pickMoveHeaderVersion } from './pick-move-header-version';
import type { SetWarmPlan } from './read-set-warm-plan';
import { readWarmHeader } from './read-warm-header';

// The warm part of a set's header, and the header's version, for a sleeping imp. It carries the
// snapshot's meta, the VM's identity and the guest's inside link, and none of the DNS answers that
// the guest held: the receiver resolves its own.
export async function readSetWarmHeader(
  deps: Readonly<{ db: ImpDatabase; storage: Pick<StorageBackend, 'resolveImpPaths'> }>,
  parts: SetMoveStartParts,
  imp: Readonly<ImpRecord>,
  progress: Readonly<{ warm?: SetWarmPlan | undefined; needsSystemDrive?: boolean | undefined }>,
): Promise<
  { header: NonNullable<MoveHeader['warm']>; version: MoveHeader['version'] } | undefined
> {
  if (progress.warm === undefined) {
    return undefined;
  }

  const memory = await parts.sleepMemory.read(imp.id);

  invariant(memory !== null, 'a move that carries the memory of an imp finds it again');

  const warm = await readWarmHeader(
    {
      config: parts.config,
      db: deps.db,
      storage: deps.storage,
      egress: parts.egress,
      readWarmHost: parts.readWarmHost,
      ...(parts.readTapMac !== undefined && { readTapMac: parts.readTapMac }),
      ...(parts.readNetnsTapMac !== undefined && { readNetnsTapMac: parts.readNetnsTapMac }),
    },
    imp,
    {
      meta: memory.meta,
      isDriveIncluded: progress.needsSystemDrive === true,
      vmstate: memory.vmstate,
      memFile: memory.memFile,
    },
  );

  const address = deriveSlotAddress(imp.slot, { subnet: parts.config.subnet, portBase: 0 });

  return {
    header: { ...warm, answers: [] },
    version: pickMoveHeaderVersion(warm.link, buildHostTapLink(address)),
  };
}
