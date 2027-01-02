import invariant from 'tiny-invariant';
import type { ImpTransaction } from '../../platform/db/open-database';
import type { ImpPaths } from '../../vm/storage/build-imp-paths';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import type { VmDriver } from '../drivers/vm/types';
import { buildImpDiskHolder } from '../files/artifacts/build-imp-disk-holder';
import type { ArtifactService } from '../files/artifacts/types';
import { fitStoppedDisk } from '../life/grow/fit-stopped-disk';
import type { StoppedDiskFit } from '../life/grow/types';
import { removeLockedImp } from '../life/remove/remove-locked-imp';
import { stopLockedImp } from '../life/remove/stop-locked-imp';
import type { ImpRemovalCalls } from '../life/remove/types';
import { readDiskHeldArtifactIds } from '../life/restore/read-disk-held-artifact-ids';
import { createNewImpMemory } from '../life/saved-memory/create-new-imp-memory';
import type { SleepMemory } from '../life/saved-memory/types';
import type { ImpRecord } from '../rows/list-imps';
import type { ImpClaimColumns } from '../rows/to-imp-claim';
import { isRefused } from '../tables/refused';
import type { Refused } from '../tables/refused';
import type { Claim } from '../write-imp/claim';
import { toStoredImp } from '../write-imp/to-stored-imp';
import { createImpCreation } from './create-imp-creation';
import { checkCreatable, prepareNewImp } from './prepare-new-imp';
import type { CreateDiskSizing, CreateImpInput, ImpCreation, NewImpDeps } from './types';

type CreationCalls = Pick<
  Parameters<typeof createImpCreation>[0],
  'ids' | 'definition' | 'findRunner' | 'turns' | 'bootImp' | 'updateState'
>;

interface NewImpsDeps extends NewImpDeps, CreationCalls, ImpRemovalCalls, StoppedDiskFit {
  readonly encodeClaim: (claim: Claim) => ImpClaimColumns;
  readonly disk: CreateDiskSizing['disk'];
  readonly storage: Pick<StorageBackend, 'kind' | 'openPart' | 'createImpDisk' | 'removeImpDisk'>;
  readonly artifacts: Pick<ArtifactService, 'holdArtifact' | 'releaseArtifact' | 'readTagged'>;
  readonly sleepMemory: Pick<SleepMemory, 'read'>;
  readonly findPaths: (impId: string) => ImpPaths;
  readonly vms: ImpRemovalCalls['vms'] & Pick<VmDriver, 'setupMemoryFiles'>;
}

export interface NewImps extends ImpCreation<CreateImpInput> {
  // refuses a create that `runCreate` would refuse now, for a caller that has work to do first
  readonly checkCreatable: (
    input: CreateImpInput & { readonly name: string },
  ) => Promise<Refused | null>;
}

export function createNewImps(deps: NewImpsDeps): NewImps {
  const creation = createImpCreation<CreateImpInput>({
    db: deps.db,
    now: deps.now,
    ids: deps.ids,
    definition: deps.definition,
    findRunner: deps.findRunner,
    turns: deps.turns,
    prepare: async (input, create) => {
      const claim = input.claim;

      invariant(claim?.ownerMay !== 'remove', 'a create makes no imp only to remove it');

      const isBooted = create.start !== 'stopped' && input.memoryFiles === undefined;

      invariant(
        claim?.ownerMay !== 'keep' || !isBooted,
        'nobody may boot an imp under a keep claim, so its create leaves it stopped or asleep',
      );

      const columns = claim === undefined ? undefined : deps.encodeClaim(claim);

      const writeInserted = async (
        trx: ImpTransaction,
        imp: ImpRecord,
      ): Promise<Refused | null> => {
        const refused = await input.onInserted?.(trx, toStoredImp(imp));

        if (isRefused(refused)) {
          return refused;
        }

        await create.onInserted(trx, imp);

        return null;
      };

      const prepared = await prepareNewImp(deps, { ...input, onInserted: writeInserted }, columns);

      return isRefused(prepared) ? prepared : { ...prepared, token: claim?.token };
    },
    createDisk: (id, key) => deps.storage.createImpDisk(id, { kind: 'artifact', key }),
    releaseDiskSource: async (trx, id) => {
      // a ZFS clone needs the files that it came from
      if (deps.storage.kind === 'zfs') {
        return;
      }

      for (const held of await readDiskHeldArtifactIds(trx, id)) {
        await deps.artifacts.releaseArtifact(held, { holder: buildImpDiskHolder(id) }, trx);
      }
    },
    bootImp: deps.bootImp,
    updateState: deps.updateState,
    memory: createNewImpMemory({
      artifacts: deps.artifacts,
      sleepMemory: deps.sleepMemory,
      findPaths: deps.findPaths,
      setupMemoryFiles: deps.vms.setupMemoryFiles,
    }),
    diskSizing: {
      db: deps.db,
      disk: deps.disk,
      fitFilesystem: (imp) => fitStoppedDisk(deps, imp),
    },
    clearDisk: async (imp) => {
      await stopLockedImp(deps, imp);

      await deps.storage.removeImpDisk(imp.id, []);
    },
    removeImp: (imp) => removeLockedImp(deps, imp),
  });

  return { ...creation, checkCreatable: (input) => checkCreatable(deps, input) };
}
