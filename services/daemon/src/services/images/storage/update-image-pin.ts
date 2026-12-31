import invariant from 'tiny-invariant';
import { readImageByName } from '../../../platform/db/create-image';
import type { ImageRecord } from '../../../platform/db/image-record';
import type { ImpDatabase, ImpQueries } from '../../../platform/db/open-database';
import type { LiveGuard } from '../../../platform/db/types';
import type { RequireImagePin } from '../types';

interface PinWrite {
  readonly isPinned: boolean;
  readonly subject: string;

  // checks the caller in the transaction that writes the pin; without it, `refPrefix` limits the pin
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
    await trx
      .insertInto('artifact_holders')
      .orIgnore()
      .values({ artifact_id: image.id, holder: `pin:${pin.subject}` })
      .execute();

    return;
  }

  // A name the caller may not touch can share the artifact, and its pin is not the caller's to
  // clear, so a scoped caller drops only its own.
  const names = await trx
    .selectFrom('artifact_tags')
    .select('ref')
    .where('artifact_id', '=', image.id)
    .where('scope', '=', 'images')
    .where('alias_of', 'is', null)
    .execute();

  const isShared =
    refPrefix !== null && names.some((held) => !(held.ref ?? '').startsWith(refPrefix));

  await trx
    .deleteFrom('file_holds')
    .where('artifact_id', '=', image.id)
    .where((eb) =>
      isShared ? eb('holder', '=', `pin:${pin.subject}`) : eb('holder', 'like', 'pin:%'),
    )
    .execute();
}
