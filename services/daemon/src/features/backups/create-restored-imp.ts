import { formatImpRef } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import { toSettledResult } from '@zgeoff/std';
import { isRefused } from '../../core/tables/refused';
import { BackupError } from './backup-error';
import { createRestoredFiles } from './create-restored-files';
import { resolveRestoredCpuLimit } from './resolve-restored-cpu-limit';
import type { ResticSnapshot } from './restic';
import type {
  LoweredCpuLimit,
  RestorableImp,
  RestoredImage,
  RestoredImp,
  RestoredImpDeps,
  SkippedGrant,
} from './types';

interface RestoreTarget {
  readonly name: string;
  readonly image: RestoredImage;
}

interface CreatedImp {
  readonly imp: RestoredImp;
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
): Promise<CreatedImp> {
  const imp = options.imp;
  const name = options.target.name;
  const definition = imp.copy.definition;

  const original = await deps.store.readImp(imp.id);

  const isSecond = original !== undefined;
  const cpu = resolveRestoredCpuLimit(definition.cpuLimit, deps.imps.readHostCpus());

  const createImp = await deps.imps.prepareImp({
    id: isSecond ? Bun.randomUUIDv7() : imp.id,
    name,
    copy: imp.copy,
    image: options.target.image,
    needsNewIdentity: isSecond || definition.needsNewIdentity,
    cpuLimit: cpu.limit,
  });

  if (isRefused(createImp)) {
    throw new BackupError(createImp.code, createImp.message);
  }

  try {
    const files = await createRestoredFiles(deps, options);
    const created = await createImp(files);

    if (isRefused(created)) {
      throw new BackupError(created.code, created.message);
    }

    const loweredCpuLimit =
      cpu.lowered === null
        ? null
        : { imp: formatImpRef({ project: imp.project, name }), ...cpu.lowered };

    return {
      imp: created.imp,
      skippedGrants: created.skippedGrants.map((grant) => ({
        imp: name,
        secret: grant.secret,
        reason: grant.reason,
      })),
      loweredCpuLimit,
    };
  } finally {
    const dropped = await toSettledResult(
      deps.transact((trx) => deps.files.dropFiles(trx, deps.restoreHold)),
    );

    // the next start drops it too
    if (dropped.status === 'rejected') {
      deps.buildLog(name).warn('the restored files are still held: {error}', {
        error: getErrorMessage(dropped.reason),
      });
    }
  }
}
