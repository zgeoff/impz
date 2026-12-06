import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { formatImpRef } from '@impz/api';
import type { Clock } from '@zgeoff/std';
import { systemClock } from '@zgeoff/std';
import { readImageArtifact, readImageByName } from '../../platform/db/create-image';
import type { ImageRecord } from '../../platform/db/create-image';
import type { ImpDatabase } from '../../platform/db/open-database';
import type { ImpTarget } from '../../platform/db/read-imp-by-target';
import {
  buildConflictError,
  buildInvalidStateError,
  buildNotBackedUpError,
} from '../../platform/errors/build-not-found-error';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { ArtifactService } from '../../vm/storage/artifacts/types';
import { buildImageTarsDir } from '../../vm/storage/build-imp-paths';
import type { DiskBudget } from '../../vm/storage/disk-budget';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import type { StorageGate } from '../../vm/storage/storage-gate';
import type { ImpsConfig } from '../imps-config';
import type { DiskFreezer } from '../imps/create-consistent-disk';
import { createConsistentDisk } from '../imps/create-consistent-disk';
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
  readonly imps: Pick<ImpCheckpointHooks, 'lockImp' | 'requireRunningImp' | 'dialImp'>;
  readonly storage: Pick<StorageBackend, 'openPart'>;
  readonly findArtifacts: () => Pick<ArtifactService, 'createArtifact'>;

  readonly storageGate: StorageGate;

  readonly diskBudget: Pick<DiskBudget, 'requireRoom'>;
  readonly runImageEviction: () => Promise<void>;
  readonly clock?: Pick<Clock, 'now'>;
  readonly freezer?: DiskFreezer;
}

export function createTemplateService(deps: TemplateServiceDeps): TemplateService {
  const clock = deps.clock ?? systemClock;

  const withConsistentDisk = createConsistentDisk({
    imps: deps.imps,
    freezer: deps.freezer,
  });

  // The imp's image keeps its OCI config beside its disk; the template keeps a copy of it. An imp
  // whose image is gone has none, and the template's is empty.
  const writeConfigFile = async (artifactId: string | null): Promise<string> => {
    const directory = buildImageTarsDir(deps.config.dataDir);
    const target = join(directory, `${Bun.randomUUIDv7()}.config.json`);

    mkdirSync(directory, { recursive: true });

    const image = artifactId === null ? undefined : await readImageArtifact(deps.db, artifactId);

    const diskPath =
      image === undefined ? undefined : await deps.storage.openPart(image.storageKey, 'disk');

    const config = diskPath === undefined ? undefined : join(dirname(diskPath), 'config.json');

    const configText =
      config !== undefined && existsSync(config) ? await Bun.file(config).text() : '{}';

    writeFileSync(target, configText);

    return target;
  };

  const writeTemplate = async (target: Readonly<ImpTarget>, name: string): Promise<ImageRecord> => {
    requireClientImageName(name);

    await requireUnaliasedName(deps.db, name);

    await deps.diskBudget.requireRoom(0);

    // The storage gate is joined before the imp lock, in the order a backup run takes them.
    return deps.storageGate.join(() =>
      deps.imps.lockImp(target, async (imp) => {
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

        const started = clock.now();
        const digest = `${TEMPLATE_DIGEST_PREFIX}${Bun.randomUUIDv7()}`;
        const ref = `imp:${imp.name}`;

        const configPath = await writeConfigFile(imp.imageArtifactId);

        try {
          const created = await withConsistentDisk(imp, 'template', () =>
            deps.findArtifacts().createArtifact({
              kind: 'template',

              // the imp's name, which the template's access check reads
              origin: { impId: imp.name },
              source: { kind: 'imp-disk', impId: imp.id },
              meta: { ref, source: 'imp', arch: deps.config.guestArch, sourceImpID: imp.id },
              sourceDigest: digest,
              configPath,
              tag: { scope: 'images', name },
              tagRef: ref,
            }),
          );

          if (created.kind === 'refused') {
            return throwImageRefusal(created.refusal, name);
          }
        } finally {
          rmSync(configPath, { force: true });
        }

        const image = await readImageByName(deps.db, name);

        if (image === undefined) {
          throw new Error(`template ${name} was written and is gone`);
        }

        const durationMs = Math.round(clock.now() - started);

        getImpdLogger('image')
          .with({ imp: imp.name })
          .info('template {name} in {durationMs}ms', { name, durationMs });

        return image;
      }),
    );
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
