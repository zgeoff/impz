import invariant from 'tiny-invariant';
import type { Files, Hold } from '../../core/files/types';
import type { FilesID, Trx } from '../../core/tables/types';
import type { ImpQueries } from '../../platform/db/open-database';
import { readImageArtifact } from '../../services/images/storage/create-image';
import type { BackupHostParts, HeldHostParts, HeldPart, HeldPartFile, SavedImage } from './types';

interface ReadHostPartsDeps {
  readonly hostParts: BackupHostParts;
  readonly files: Pick<Files, 'holdFiles'>;
  readonly runHold: Hold;
}

interface HostPartReads {
  readonly trx: Trx;
  readonly db: ImpQueries;
}

// What the host has besides imps, all of one moment. `hasSensitive` brings the parts that only a
// backup with the copy of the database may have.
export async function readHostParts(
  deps: ReadHostPartsDeps,
  reads: HostPartReads,
  hasSensitive: boolean,
): Promise<HeldHostParts> {
  const parts: Record<string, HeldPart> = {};
  const imagesPart = deps.hostParts.images;

  const read = await imagesPart.read(reads.trx);

  const saved = imagesPart.parse(read.value);

  invariant(saved, 'The images service reads what it wrote.');

  parts[imagesPart.name] = {
    value: read.value,
    files: await holdPartFiles(deps, reads, read.files, saved.images),
  };

  for (const part of deps.hostParts.others) {
    if (!part.isSensitive || hasSensitive) {
      const other = await part.read(reads.trx);

      invariant(other.files.length === 0, `The part ${part.name} has files, and only images may.`);

      parts[part.name] = { value: other.value, files: [] };
    }
  }

  return { images: saved.images, parts };
}

// Leaves out files that the host has lost.
async function holdPartFiles(
  deps: ReadHostPartsDeps,
  reads: HostPartReads,
  ids: readonly FilesID[],
  images: readonly SavedImage[],
): Promise<HeldPartFile[]> {
  const files: HeldPartFile[] = [];

  for (const id of ids) {
    const image = images.find((each) => each.filesID === id);

    invariant(image, `The part of images names no image with the files ${id}.`);

    const refused = await deps.files.holdFiles(reads.trx, id, deps.runHold);

    if (refused !== null) {
      continue;
    }

    const held = await readImageArtifact(reads.db, id);

    invariant(held, `The run holds the files ${id}.`);

    files.push({
      id,
      digest: image.digest,
      storageKey: held.storageKey,
      origin: held.sourceImpID,
      createdAtMs: held.createdAt.getTime(),
    });
  }

  return files;
}
