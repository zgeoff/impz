import type { GuestArch, ImageSource } from '@impz/api';
import * as z from 'zod';
import { readImageByName } from '../../platform/db/create-image';
import type { ImageRecord } from '../../platform/db/create-image';
import type { ImpDatabase } from '../../platform/db/open-database';
import { buildConflictError } from '../../platform/errors/build-not-found-error';
import type { ArtifactService } from '../../vm/storage/artifacts/types';
import { throwImageRefusal } from './throw-image-refusal';

interface ImageArtifactWriteDeps {
  readonly db: ImpDatabase;
  readonly artifacts: Pick<ArtifactService, 'createArtifact'>;
}

interface ImageArtifactWrite {
  readonly name: string;
  readonly ref: string;

  // the registry's digest or the build hash
  readonly digest: string;
  readonly source: ImageSource;
  readonly arch: GuestArch;
  readonly sourceImp: string | null;
  readonly tarPath: string;

  // the image's OCI config
  readonly config: unknown;
}

const ConfigSchema = z.json();

// Makes a new artifact of the image's root filesystem tar, and moves the name's tag to it, and the
// tag of each alias of the name, in the one transaction that commits the artifact.
export async function writeImageArtifact(
  deps: ImageArtifactWriteDeps,
  write: Readonly<ImageArtifactWrite>,
): Promise<ImageRecord> {
  const structuredConfig = ConfigSchema.parse(structuredClone(write.config ?? {}));

  const created = await deps.artifacts.createArtifact({
    kind: 'image',
    origin: write.sourceImp === null ? null : { impId: write.sourceImp },
    source: {
      kind: 'tar',
      path: write.tarPath,
      config: structuredConfig,
    },
    meta: { ref: write.ref, source: write.source, arch: write.arch },
    sourceDigest: write.digest,
    tag: { scope: 'images', name: write.name },
    tagRef: write.ref,
  });

  if (created.kind === 'refused') {
    const held = await readImageByName(deps.db, write.name);

    if (held?.source === 'imp') {
      throw buildConflictError(
        'image',
        write.name,
        `image ${write.name} is a template; make it again from an imp, or pick another name`,
      );
    }

    return throwImageRefusal(created.refusal, write.name);
  }

  const image = await readImageByName(deps.db, write.name);

  if (image === undefined) {
    throw new Error(`image ${write.name} was written and is gone`);
  }

  return image;
}
