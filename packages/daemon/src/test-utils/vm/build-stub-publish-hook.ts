import { resolveImageDigest } from '../../vm/storage/resolve-image-digest';
import type { ImageDigest, StorageBackend } from '../../vm/storage/storage-backend';

type AfterPublish = (digest: string) => Promise<unknown>;

export function buildStubPublishHook() {
  const hook: { after: AfterPublish } = { after: () => Promise.resolve() };

  return {
    wrap: <T extends Pick<StorageBackend, 'createImage'>>(storage: T): T => ({
      ...storage,
      createImage: async (digest: ImageDigest, write: (directory: string) => Promise<void>) => {
        await storage.createImage(digest, write);
        await hook.after(resolveImageDigest(digest));
      },
    }),
    setAfterPublish: (after: AfterPublish) => {
      hook.after = after;
    },
  };
}
