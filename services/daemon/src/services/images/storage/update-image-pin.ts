import invariant from 'tiny-invariant';
import type { LiveGuard } from '../../../api/types';
import type { ImpDatabase, ImpQueries } from '../../../platform/db/open-database';
import type { RequireImagePin } from '../types';
import { readImageByName } from './create-image';
import type { ImageRecord } from './image-record';

interface PinWrite {
  readonly isPinned: boolean;
  readonly subject: string;
  readonly caller?: { readonly guard: LiveGuard; readonly requirePin: RequireImagePin };
}

export async function updateImagePin(
  db: ImpDatabase,
  name: string,
  pin: Readonly<PinWrite>,
  refPrefix: string | null = null,
): Promise<ImageRecord | undefined> {
  const updated = await db.transaction().execute(async (trx) => {
    const live = await pin.caller?.guard(trx);
    const image = await readImageByName(trx, name);

    if (image === undefined) {
      return null;
    }

    const currentPrefix =
      pin.caller === undefined || live === undefined
        ? refPrefix
        : pin.caller.requirePin(live, image);

    if (currentPrefix !== null && !image.ref.startsWith(currentPrefix)) {
      return null;
    }

    await writeImagePin(trx, image, pin, currentPrefix);

    const pinned = await readImageByName(trx, name);

    invariant(pinned !== undefined, 'The pinned image keeps its name.');

    return pinned;
  });

  return updated ?? undefined;
}

async function writeImagePin(
  trx: ImpQueries,
  image: ImageRecord,
  pin: Readonly<Pick<PinWrite, 'isPinned' | 'subject'>>,
  refPrefix: string | null,
): Promise<void> {
  if (pin.isPinned) {
    invariant(/^\P{Cc}+$/u.test(pin.subject), 'A pin needs a subject with no control character.');

    await trx
      .insertInto('file_holds')
      .values({ artifact_id: image.id, holder: `pin:${pin.subject}` })
      .onConflict((conflict) => conflict.doNothing())
      .execute();

    return;
  }

  // A name the caller may not touch can share the artifact, and its pin is not the caller's to
  // clear, so a scoped caller drops only its own.
  const names = await trx
    .selectFrom('file_holds')
    .innerJoin('image_names', 'image_names.name', 'file_holds.label')
    .select('image_names.ref')
    .where('file_holds.artifact_id', '=', image.id)
    .where('file_holds.holder', '=', 'images')
    .execute();

  const isShared = refPrefix !== null && names.some((held) => !held.ref.startsWith(refPrefix));

  await trx
    .deleteFrom('file_holds')
    .where('artifact_id', '=', image.id)
    .where((eb) =>
      isShared ? eb('holder', '=', `pin:${pin.subject}`) : eb('holder', 'like', 'pin:%'),
    )
    .execute();
}
