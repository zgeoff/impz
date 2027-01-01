import * as z from 'zod';
import type { ArtifactService } from '../../core/files/artifacts/types';
import type { ImpDatabase } from '../../platform/db/open-database';
import { buildConflictError } from '../../platform/errors/build-not-found-error';
import { readImageByName } from '../../services/images/storage/create-image';
import { createNamedImageArtifact } from './create-named-image-artifact';

interface ImageArtifactWriteDeps {
  readonly db: ImpDatabase;
  readonly artifacts: Pick<ArtifactService, 'createArtifact'>;
}

const ConfigSchema = z.json();

// Makes a new artifact of the image's root filesystem tar, and moves the name to it.
export function createTestImageWriter(deps: ImageArtifactWriteDeps) {
  return async (
    write: Readonly<{
      name: string;
      ref: string;
      digest: string;
      arch: string;
      tarPath: string;
      config: unknown;
    }>,
  ) => {
    const structuredConfig = ConfigSchema.parse(structuredClone(write.config ?? {}));

    const created = await createNamedImageArtifact(deps, {
      name: write.name,
      ref: write.ref,
      files: {
        kind: 'image',
        origin: null,
        source: {
          kind: 'tar',
          path: write.tarPath,
          config: structuredConfig,
        },
        meta: { ref: write.ref, source: 'oci', arch: write.arch },
        sourceDigest: write.digest,
      },
      check: async (trx) => {
        const current = await readImageByName(trx, write.name);

        if (current?.source === 'imp') {
          throw buildConflictError(
            'image',
            write.name,
            `image ${write.name} is a template; make it again from an imp, or pick another name`,
          );
        }

        const alias = await trx
          .selectFrom('image_aliases')
          .select('alias')
          .where('alias', '=', write.name)
          .executeTakeFirst();

        if (alias !== undefined) {
          throw buildConflictError(
            'image',
            write.name,
            `image name ${write.name} is held by an alias; remove the alias first`,
          );
        }
      },
    });

    if (created.kind === 'refused') {
      throw new Error(`the image ${write.name} was refused: ${created.refusal.code}`);
    }

    const image = await readImageByName(deps.db, write.name);

    if (image === undefined) {
      throw new Error(`image ${write.name} was written and is gone`);
    }

    return image;
  };
}
