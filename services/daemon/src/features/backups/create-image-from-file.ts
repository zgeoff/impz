import type { GuestArch, ImageSource } from '@impz/api';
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
  readonly source: ImageSource;
  readonly sourceImpID: string | null;
  readonly arch: GuestArch;

  readonly rootfsPath: string;

  // a template has no config, so nothing need be at the path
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
  const hasConfig = await Bun.file(image.configPath).exists();

  const tagged =
    existing === undefined
      ? await deps.artifacts.createArtifact({
          kind: image.source === 'imp' ? 'template' : 'image',
          origin: image.sourceImpID === null ? null : { impId: image.sourceImpID },
          source: { kind: 'files', parts: { disk: image.rootfsPath } },
          ...(hasConfig && { configPath: image.configPath }),
          meta: {
            ref: image.ref,
            source: image.source,
            arch: image.arch,
            ...(image.sourceImpID !== null && { sourceImpID: image.sourceImpID }),
          },
          sourceDigest: image.digest,
          tag: { scope: 'images', name },
          tagRef: image.ref,
        })
      : await deps.artifacts.holdArtifact(existing.id, {
          tag: { scope: 'images', name },
          detail: { ref: image.ref, atMs: deps.now() },
        });

  // the name was free a moment ago, so only an image or an alias made since then refuses it
  if (tagged.kind === 'refused') {
    throw new Error(`the image ${name} was refused: ${tagged.refusal.code}`);
  }

  return name;
}
