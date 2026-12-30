import { rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { formatImpRef } from '@impz/api';
import type { Imp } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import invariant from 'tiny-invariant';
import { buildCopyInput } from '../../core/definition/build-copy-input';
import { parseCopy } from '../../core/definition/parse-copy';
import type { ManifestImp } from '../../features/backups/backup-manifest';
import { resolveRestoredCpuLimit } from '../../features/backups/resolve-restored-cpu-limit';
import type { ResticSnapshot } from '../../features/backups/restic';
import { readHostGuestArch } from '../../platform/arch/read-host-guest-arch';
import { checkpointsCopyPart } from '../../platform/db/checkpoint-record';
import { readImpById } from '../../platform/db/list-imps';
import { resolveImportedPolicy } from '../../platform/db/resolve-imported-policy';
import { restoreGrants } from '../../platform/db/restore-grants';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { writeChangedBlocks } from '../../vm/storage/write-changed-blocks';
import { replayCheckpoints } from '../imp-import/replay-checkpoints';
import type { LoweredCpuLimit, RestoreDeps, SkippedGrant } from './types';

interface RestoreTarget {
  readonly name: string;
  readonly image: string;
}

interface RestoredSizes {
  readonly diskBytes: number;
  readonly usedBytes?: number | undefined;
}

interface RestoredImp {
  readonly imp: Imp;
  readonly skippedGrants: readonly SkippedGrant[];
  readonly loweredCpuLimit: LoweredCpuLimit | null;
}

interface CreateRestoredImpOptions {
  readonly point: ResticSnapshot;
  readonly base: string;
  readonly imp: ManifestImp;
  readonly target: RestoreTarget;
  readonly workDir: string;
}

export async function createRestoredImp(
  deps: RestoreDeps,
  options: CreateRestoredImpOptions,
): Promise<RestoredImp> {
  const point = options.point;
  const base = options.base;
  const imp = options.imp;
  const target = options.target;
  const copy = parseCopy('kept', { imp, imageName: target.image });

  if ('kind' in copy) {
    throw new Error(copy.message);
  }

  const policy = copy.parts['network-policy'];
  const grants = copy.parts.grants;

  invariant(policy && grants);

  const workDir = options.workDir;
  const created: { id: string | null } = { id: null };
  const skippedGrants: SkippedGrant[] = [];

  const writeRestoredFile = (file: string, disk: string, sizes: RestoredSizes) => {
    const bytes = sizes.usedBytes === undefined ? sizes.diskBytes : 2 * sizes.usedBytes;

    return deps.diskBudget.withRoom(bytes, async () => {
      const fileDir = dirname(file);

      await deps.restic.restore(point.id, join(base, fileDir), join(workDir, fileDir), []);

      try {
        await writeChangedBlocks(join(workDir, file), disk);
      } finally {
        rmSync(join(workDir, fileDir), { recursive: true, force: true });
      }
    });
  };

  const writeRestoredDisk = async (impId: string) => {
    created.id = impId;

    const disk = await replayCheckpoints(deps, {
      impId,
      checkpoints: checkpointsCopyPart.pick('kept', imp.checkpoints).value ?? [],
      writeCheckpoint: (checkpoint, _index, replayed) =>
        writeRestoredFile(checkpoint.disk, replayed, checkpoint),
    });

    await writeRestoredFile(imp.disk, disk, imp);

    // The grants go on while the imp is still `creating`, so an imp that a restart finds stopped
    // has all of them.
    const skipped = await restoreGrants(
      deps,
      { kind: 'resolved', imp: { id: impId, project: imp.project, name: target.name } },
      grants,
    );

    skippedGrants.push(
      ...skipped.map((grant) => ({
        imp: target.name,
        secret: grant.secret,
        reason: grant.reason,
      })),
    );
  };

  const networks = await deps.networks.writeMissingNetworks(policy.networks);
  const idHolder = await readImpById(deps.db, imp.id);

  const fields = buildCopyInput({
    path: 'kept',
    copy,
    given: {
      name: target.name,
      needsNewIdentity: idHolder !== undefined || copy.definition.needsNewIdentity,
    },
  });

  const cpu = resolveRestoredCpuLimit(fields.cpuLimit, deps.imps.readCpuHost().hostCpus);
  const id = idHolder === undefined ? imp.id : Bun.randomUUIDv7();
  let restored: Imp;

  try {
    deps.state.writeState({
      restoringImpIDs: [...deps.state.readState().restoringImpIDs, id],
    });

    restored = await deps.imps.createImp({
      id,
      ...fields,
      networkIds: networks.ids,
      image:
        imp.absentImageName === undefined
          ? await deps.images.resolveImage(target.image)
          : {
              kind: 'absent',
              name: imp.absentImageName,
              digest: fields.imageDigest,
              arch: readHostGuestArch(),
            },
      policy: resolveImportedPolicy({
        mode: policy.mode,
        allow: policy.allow,
        onUnknown: (mode) => {
          getImpdLogger('backup')
            .with({ imp: target.name })
            .warning('unknown egress policy {egressPolicy}; imported as none', {
              egressPolicy: JSON.stringify(mode),
            });
        },
      }),
      cpuLimit: cpu.limit,
      start: false,
      prepareDisk: writeRestoredDisk,
    });
  } catch (error) {
    await removeFailedImp(deps, target.name, created.id);

    // an imp that could not go keeps its mark, so impd's next start tries again
    if ((await readImpById(deps.db, id)) === undefined) {
      removeRestoringMark(deps, id, target.name);
    }

    await deps.networks.removeEmptyNetworks(networks.created);

    throw error;
  }

  removeRestoringMark(deps, id, target.name);

  const loweredCpuLimit =
    cpu.lowered === null
      ? null
      : { imp: formatImpRef({ project: imp.project, name: target.name }), ...cpu.lowered };

  return { imp: restored, skippedGrants, loweredCpuLimit };
}

async function removeFailedImp(
  deps: RestoreDeps,
  name: string,
  impId: string | null,
): Promise<void> {
  const found = impId === null ? undefined : await readImpById(deps.db, impId);

  if (found === undefined) {
    return;
  }

  await deps.imps.destroyImp({ kind: 'resolved', imp: found }).catch((error: unknown) => {
    getImpdLogger('backup')
      .with({ imp: name })
      .warning('a failed restore left the imp: {error}', { error: getErrorMessage(error) });
  });
}

// A mark that stays costs nothing while the imp is whole, so a failed write loses no imp.
function removeRestoringMark(deps: RestoreDeps, impID: string, name: string): void {
  try {
    const left = deps.state.readState().restoringImpIDs.filter((id) => id !== impID);

    deps.state.writeState({ restoringImpIDs: left });
  } catch (error) {
    getImpdLogger('backup')
      .with({ imp: name })
      .warning('its restore is still marked as unfinished: {error}', {
        error: getErrorMessage(error),
      });
  }
}
