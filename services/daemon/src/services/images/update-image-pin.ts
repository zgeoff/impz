import invariant from 'tiny-invariant';
import type { LiveGuard } from '../../api/types';
import { isRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';
import type { CheckImagePin, ImageRecord, ImageStorage, ImageWrites } from './types';

interface PinWrite {
  readonly isPinned: boolean;
  readonly subject: string;
  readonly caller?: { readonly guard: LiveGuard; readonly checkPin: CheckImagePin };
}

export async function updateImagePin(
  storage: Pick<ImageStorage, 'transact'>,
  name: string,
  pin: Readonly<PinWrite>,
  refPrefix: string | null = null,
): Promise<ImageRecord | Refused | undefined> {
  const updated = await storage.transact(async (store) => {
    const live = await pin.caller?.guard(store.queries);

    if (isRefused(live)) {
      return live;
    }

    const image = await store.readImageByName(name);

    if (image === undefined) {
      return null;
    }

    const allowed =
      pin.caller === undefined || live === undefined
        ? { refPrefix }
        : pin.caller.checkPin(live, image);

    if (isRefused(allowed)) {
      return allowed;
    }

    const currentPrefix = allowed.refPrefix;

    if (currentPrefix !== null && !image.ref.startsWith(currentPrefix)) {
      return null;
    }

    await writeImagePin(store, image, pin, currentPrefix);

    const pinned = await store.readImageByName(name);

    invariant(pinned !== undefined, 'The pinned image keeps its name.');

    return pinned;
  });

  return updated ?? undefined;
}

async function writeImagePin(
  store: Pick<ImageWrites, 'listNameRefs' | 'removeImagePins' | 'writeImagePin'>,
  image: ImageRecord,
  pin: Readonly<Pick<PinWrite, 'isPinned' | 'subject'>>,
  refPrefix: string | null,
): Promise<void> {
  if (pin.isPinned) {
    invariant(/^\P{Cc}+$/u.test(pin.subject), 'A pin needs a subject with no control character.');

    await store.writeImagePin(image.id, pin.subject);

    return;
  }

  // A name the caller may not touch can share the artifact, and its pin is not the caller's to
  // clear, so a scoped caller drops only its own.
  const refs = await store.listNameRefs(image.id);

  const isShared = refPrefix !== null && refs.some((ref) => !ref.startsWith(refPrefix));
  const subject = isShared ? pin.subject : null;

  await store.removeImagePins(image.id, subject);
}
