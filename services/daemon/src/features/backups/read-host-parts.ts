import invariant from 'tiny-invariant';
import type { Files, Hold } from '../../core/files/types';
import type { FilesID, Trx } from '../../core/tables/types';
import type {
  BackupHostParts,
  BackupStore,
  HeldHostParts,
  HeldPart,
  HeldPartFile,
  SavedImage,
} from './types';

interface ReadHostPartsDeps {
  readonly hostParts: BackupHostParts;
  readonly files: Pick<Files, 'holdFiles'>;
  readonly store: Pick<BackupStore, 'requireImageFiles'>;
  readonly runHold: Hold;
}

// What the host has besides imps, all of one moment. `hasSensitive` brings the parts that only a
// backup with the copy of the database may have.
export async function readHostParts(
  deps: ReadHostPartsDeps,
  trx: Trx,
  hasSensitive: boolean,
): Promise<HeldHostParts> {
  const parts: Record<string, HeldPart> = {};
  const imagesPart = deps.hostParts.images;

  const read = await imagesPart.read(trx);

  const saved = imagesPart.parse(read.value);

  invariant(saved, 'The images service reads what it wrote.');

  parts[imagesPart.name] = {
    value: read.value,
    files: await holdPartFiles(deps, trx, read.files, saved.images),
  };

  for (const part of deps.hostParts.others) {
    if (!part.isSensitive || hasSensitive) {
      const other = await part.read(trx);

      invariant(other.files.length === 0, `The part ${part.name} has files, and only images may.`);

      parts[part.name] = { value: other.value, files: [] };
    }
  }

  return { images: saved.images, parts };
}

// Leaves out files that the host has lost.
async function holdPartFiles(
  deps: ReadHostPartsDeps,
  trx: Trx,
  ids: readonly FilesID[],
  images: readonly SavedImage[],
): Promise<HeldPartFile[]> {
  const files: HeldPartFile[] = [];

  for (const id of ids) {
    const image = images.find((each) => each.filesID === id);

    invariant(image, `The part of images names no image with the files ${id}.`);

    const refused = await deps.files.holdFiles(trx, id, deps.runHold);

    if (refused !== null) {
      continue;
    }

    const held = await deps.store.requireImageFiles(trx, id);

    files.push({ ...held, digest: image.digest });
  }

  return files;
}
