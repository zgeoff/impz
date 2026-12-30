import { writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { formatImpRef } from '@impz/api';
import type { Clock } from '@zgeoff/std';
import { isRecord, toTagged } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import type { createSyncedDiskCapture } from '../../core/capture/create-synced-disk-capture';
import type { Files, Hold } from '../../core/files/types';
import type { Transactions } from '../../core/tables/create-transactions';
import { isRefused } from '../../core/tables/refused';
import type { FilesID } from '../../core/tables/types';
import { readImageArtifact, readImageByName } from '../../platform/db/create-image';
import type { ImageRecord } from '../../platform/db/create-image';
import { formatOperationPrincipal } from '../../platform/db/format-operation-principal';
import type { ImpDatabase } from '../../platform/db/open-database';
import type { ImpTarget } from '../../platform/db/read-imp-by-target';
import {
  buildConflictError,
  buildInvalidStateError,
  buildNotBackedUpError,
} from '../../platform/errors/build-not-found-error';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { writeToDiskAsync } from '../../platform/process/write-to-disk-async';
import { writeTag } from '../../vm/storage/artifacts/write-tag';
import type { DiskBudget } from '../../vm/storage/disk-budget';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import type { ImpsConfig } from '../imps-config';
import type { ImpCheckpointHooks } from '../imps/imp-service';
import { readHeldImage } from './read-held-image';
import { requireClientImageName } from './require-client-image-name';
import { requireUnaliasedName } from './require-unaliased-name';
import { throwImageRefusal } from './throw-image-refusal';

// No Docker image ID starts with this prefix, so a template's digest never collides with one.
const TEMPLATE_DIGEST_PREFIX = 'imp-';

export interface TemplateService {
  // the imp to copy, read again under its lock; a resolved imp is read by its ID
  readonly createTemplate: (imp: Readonly<ImpTarget>, name: string) => Promise<ImageRecord>;
}

interface TemplateServiceDeps {
  readonly config: ImpsConfig;
  readonly db: ImpDatabase;
  readonly imps: Pick<ImpCheckpointHooks, 'withImp'>;
  readonly storage: Pick<StorageBackend, 'openPart'>;
  readonly captureDisk: ReturnType<typeof createSyncedDiskCapture>;
  readonly files: Pick<Files, 'dropFiles'>;
  readonly transactions: Pick<Transactions, 'transact' | 'write' | 'read'>;
  readonly hold: Hold;
  readonly diskBudget: Pick<DiskBudget, 'requireRoom'>;
  readonly runImageEviction: () => Promise<void>;
  readonly clock: Pick<Clock, 'now'>;
}

export function createTemplateService(deps: TemplateServiceDeps): TemplateService {
  const clock = deps.clock;

  const readConfig = async (artifactId: string | null): Promise<string> => {
    const image = artifactId === null ? undefined : await readImageArtifact(deps.db, artifactId);

    const diskPath =
      image === undefined ? undefined : await deps.storage.openPart(image.storageKey, 'disk');

    const config = diskPath === undefined ? undefined : join(dirname(diskPath), 'config.json');
    const file = config === undefined ? null : Bun.file(config);

    const exists = await file?.exists();

    return file !== null && exists === true ? file.text() : '{}';
  };

  const writeTemplate = async (target: Readonly<ImpTarget>, name: string): Promise<ImageRecord> => {
    requireClientImageName(name);

    await requireUnaliasedName(deps.db, name);

    await deps.diskBudget.requireRoom(0);

    const id = toTagged<FilesID>(`tpl-${Bun.randomUUIDv7()}`);
    const startedAtMs = clock.now();
    let didPublish = false;

    try {
      const source = await deps.imps.withImp(target, async (imp) => {
        if (imp.state === 'creating') {
          throw buildInvalidStateError(
            imp.state,
            ['running', 'sleeping', 'stopped', 'error'],
            'template',
          );
        }

        if (!imp.isBackedUp) {
          throw buildNotBackedUpError(
            formatImpRef(imp),
            'a template of it would put its disk in every backup',
          );
        }

        const existing = await readHeldImage(deps.db, name, clock.now());

        if (existing !== undefined && existing.source !== 'imp') {
          throw buildConflictError(
            'image',
            name,
            `image ${name} is a docker image; give the template a name of its own`,
          );
        }

        const config = await readConfig(imp.imageArtifactId);

        await deps.captureDisk(imp, {
          id,
          kind: 'template',
          holds: [{ holder: deps.hold.holder, label: null }],
          principal:
            target.caller === undefined ? 'impd' : formatOperationPrincipal(target.caller.id),
          prepare: async (stage) => {
            const disk = await deps.storage.openPart(stage, 'disk');

            const path = join(dirname(disk), 'config.json');

            await writeFile(path, config);
            await writeToDiskAsync([path]);
          },
        });

        return { id: imp.id, name: imp.name };
      });

      const ref = `imp:${source.name}`;
      const digest = `${TEMPLATE_DIGEST_PREFIX}${Bun.randomUUIDv7()}`;

      const meta = {
        ref,
        source: 'imp',
        arch: deps.config.guestArch,
        sourceImpID: source.id,
        sourceImp: source.name,
      };

      const image = await deps.transactions.transact(async (trx, atMs) => {
        await deps.transactions.write(trx, async (active) => {
          const row = await active.db
            .selectFrom('artifacts')
            .select('meta')
            .where('id', '=', id)
            .executeTakeFirstOrThrow();

          const captured: unknown = row.meta === null ? null : JSON.parse(row.meta);

          invariant(isRecord(captured), `Template ${id} has no captured metadata.`);

          active.markMutation();

          await active.db
            .updateTable('artifacts')
            .set({
              source_digest: digest,
              meta: JSON.stringify({ ...captured, ...meta }),
              last_used_at: atMs,
              seal_deferred: 0,
            })
            .where('id', '=', id)
            .execute();

          const tag = await writeTag(active.db, id, { scope: 'images', name }, { ref, atMs });

          if (tag.kind === 'refused') {
            throwImageRefusal(tag.refusal, name);
          }
        });

        await deps.files.dropFiles(trx, deps.hold, id);

        const published = await readImageByName(deps.transactions.read(trx), name);

        invariant(published, `Template ${name} was written and is gone.`);

        return published;
      });

      invariant(!isRefused(image));

      didPublish = true;

      getImpdLogger('image')
        .with({ imp: source.name })
        .info('template {name} in {durationMs}ms', {
          name,
          durationMs: Math.round(clock.now() - startedAtMs),
        });

      return image;
    } finally {
      if (!didPublish) {
        await deps.transactions.transact((trx) => deps.files.dropFiles(trx, deps.hold, id));
      }
    }
  };

  return {
    createTemplate: async (target, name) => {
      try {
        return await writeTemplate(target, name);
      } finally {
        await deps.runImageEviction();
      }
    },
  };
}
