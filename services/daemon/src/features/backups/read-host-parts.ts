import invariant from 'tiny-invariant';
import type { Files, Hold } from '../../core/files/types';
import type { FilesID, Json, Trx } from '../../core/tables/types';
import type { ImpQueries } from '../../platform/db/open-database';
import type { BackupHostParts, SavedImage } from './types';

// saved files that a part names, which the run holds until its upload has ended
export interface HeldPartFile {
  readonly id: string;

  // names their folder in the backup
  readonly digest: string;
  readonly storageKey: string;
  readonly origin: string | null;
  readonly wasPending: boolean;
  readonly createdAtMs: number;
}

interface HeldPart {
  readonly value: Json;
  readonly files: readonly HeldPartFile[];
}

export interface HeldHostParts {
  readonly images: readonly SavedImage[];

  // by the name of the part
  readonly parts: Readonly<Record<string, HeldPart>>;
}

interface ReadHostPartsDeps {
  readonly hostParts: BackupHostParts;
  readonly files: Pick<Files, 'holdFiles' | 'listFiles'>;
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

    const [found] = await deps.files.listFiles({ id }, reads.trx);
    const refused = await deps.files.holdFiles(reads.trx, id, deps.runHold);

    if (found === undefined || refused !== null) {
      continue;
    }

    const row = await reads.db
      .selectFrom('artifacts')
      .select('storage_key')
      .where('id', '=', id)
      .executeTakeFirstOrThrow();

    files.push({
      id,
      digest: image.digest,
      storageKey: row.storage_key,
      origin: found.origin,
      wasPending: found.wasPending,
      createdAtMs: found.createdAtMs,
    });
  }

  return files;
}
