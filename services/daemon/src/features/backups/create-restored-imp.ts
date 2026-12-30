import { formatImpRef } from '@impz/api';
import type { Imp } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import { toSettledResult } from '@zgeoff/std';
import { toCreateParams } from '../../core/create/to-create-params';
import { readImpById } from '../../platform/db/list-imps';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { buildRestoredInput } from './build-restored-input';
import { createRestoredFiles } from './create-restored-files';
import type { RestoredImage } from './pick-restored-image';
import type { ResticSnapshot } from './restic';
import type { LoweredCpuLimit, RestorableImp, RestoredImpDeps, SkippedGrant } from './types';
import { writeRestoredCheckpoint } from './write-restored-checkpoint';
import { writeRestoredGrants } from './write-restored-grants';

interface RestoreTarget {
  readonly name: string;
  readonly image: RestoredImage;
}

interface RestoredImp {
  readonly imp: Imp;
  readonly skippedGrants: readonly SkippedGrant[];
  readonly loweredCpuLimit: LoweredCpuLimit | null;
}

interface CreateRestoredImpOptions {
  readonly point: ResticSnapshot;
  readonly base: string;
  readonly imp: RestorableImp;
  readonly target: RestoreTarget;
  readonly workDir: string;
}

// Downloads the imp's files first, and then makes the imp with all that it had in one commit. The
// restore's hold keeps the files until the imp holds them.
export async function createRestoredImp(
  deps: RestoredImpDeps,
  options: CreateRestoredImpOptions,
): Promise<RestoredImp> {
  const imp = options.imp;
  const target = options.target;

  const original = await readImpById(deps.db, imp.id);

  const log = getImpdLogger('backup').with({ imp: target.name });

  const wanted = buildRestoredInput({
    imp,
    name: target.name,
    image: target.image,
    newID: original === undefined ? null : Bun.randomUUIDv7(),
    hostCpus: deps.imps.readCpuHost().hostCpus,
    onUnknownPolicy: (mode) => {
      log.warning('unknown egress policy {egressPolicy}; imported as none', {
        egressPolicy: JSON.stringify(mode),
      });
    },
  });

  await deps.requireCreatable(wanted.input);

  const networks = await deps.networks.writeMissingNetworks(wanted.networks);

  const skipped: SkippedGrant[] = [];

  try {
    const files = await createRestoredFiles(deps, options);

    const restored = await deps.runCreate({
      params: toCreateParams({
        name: target.name,
        project: imp.project,
        labels: imp.copy.definition.labels,
      }),
      principal: null,
      start: 'stopped',
      readInput: async () => {
        // the download can take hours, and the image can be removed or give up its name in them
        const digest = target.image.digest;
        const image = digest === null ? undefined : await deps.readImage(digest);

        return {
          ...wanted.input,
          ...(image !== undefined && { image }),
          networkIds: networks.ids,
          diskFiles: files.disk,
          onInserted: async (trx: ImpTransaction, created: ImpRecord) => {
            for (const checkpoint of files.checkpoints) {
              await writeRestoredCheckpoint(trx, created.id, checkpoint, deps.db.log.now());
            }

            const left = await writeRestoredGrants(trx, created, wanted.grants);

            for (const grant of left) {
              skipped.push({ imp: target.name, secret: grant.secret, reason: grant.reason });
            }
          },
        };
      },
    });

    const loweredCpuLimit =
      wanted.loweredCpu === null
        ? null
        : { imp: formatImpRef({ project: imp.project, name: target.name }), ...wanted.loweredCpu };

    return { imp: await deps.imps.toApi(restored), skippedGrants: skipped, loweredCpuLimit };
  } catch (error) {
    await deps.networks.removeEmptyNetworks(networks.created);

    throw error;
  } finally {
    const dropped = await toSettledResult(
      deps.transactions.transact((trx) => deps.files.dropFiles(trx, deps.restoreHold)),
    );

    // the next start drops it too
    if (dropped.status === 'rejected') {
      log.warning('the restored files are still held: {error}', {
        error: getErrorMessage(dropped.reason),
      });
    }
  }
}
