import type { GuestArch, ImageSource } from '@impz/api';
import { throwImageRefusal } from '../../imps/images/throw-image-refusal';
import { readHostGuestArch } from '../../platform/arch/read-host-guest-arch';
import { requireGuestArch } from '../../platform/arch/require-guest-arch';
import { readImageArtifactByDigest } from '../../platform/db/create-image';
import type { ImpDatabase } from '../../platform/db/open-database';
import type { ArtifactService } from '../../vm/storage/artifacts/types';
import { resolveImportedImageName } from './resolve-imported-image-name';

export interface ImageImportDeps {
  readonly db: ImpDatabase;
  readonly artifacts: Pick<ArtifactService, 'createArtifact' | 'holdArtifact'>;
  readonly now: () => number;
}

export interface ImportedImage {
  readonly name: string;
  readonly ref: string;
  readonly digest: string;

  // the digest the sender or the backup knew the image by, when it differs from `digest`
  readonly receivedDigest: string | null;
  readonly source: ImageSource;
  readonly sourceImp: string | null;
  readonly arch: GuestArch;

  readonly rootfsPath: string;
  readonly configPath: string;
}

// Makes an artifact of finished image files. An image that the host has under the digest gets the
// new name as one more tag, and the files are not written twice.
export async function createImageFromFile(
  deps: ImageImportDeps,
  image: ImportedImage,
): Promise<string> {
  requireGuestArch(`image ${image.name}`, image.arch, readHostGuestArch());

  const name = await resolveImportedImageName(deps.db, image.name, image.digest);
  const existing = await readImageArtifactByDigest(deps.db, [image.digest]);

  if (existing !== undefined) {
    const held = await deps.artifacts.holdArtifact(existing.id, {
      tag: { scope: 'images', name },
      detail: { ref: image.ref, atMs: deps.now() },
    });

    if (held.kind === 'refused') {
      return throwImageRefusal(held.refusal, name);
    }

    return name;
  }

  const created = await deps.artifacts.createArtifact({
    kind: image.source === 'imp' ? 'template' : 'image',
    origin: image.sourceImp === null ? null : { impId: image.sourceImp },
    source: { kind: 'files', parts: { disk: image.rootfsPath } },
    configPath: image.configPath,
    meta: {
      ref: image.ref,
      source: image.source,
      arch: image.arch,
      ...(image.receivedDigest !== null &&
        image.receivedDigest !== image.digest && { receivedDigest: image.receivedDigest }),
    },
    sourceDigest: image.digest,
    tag: { scope: 'images', name },
    tagRef: image.ref,
  });

  if (created.kind === 'refused') {
    return throwImageRefusal(created.refusal, name);
  }

  return name;
}
