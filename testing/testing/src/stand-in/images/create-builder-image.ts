import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { BUILDER_IMAGE } from '@impz/daemon/host/imps/images/builders/create-builders';
import { createImage } from '@impz/daemon/host/platform/db/create-image';
import type { ImageRecord } from '@impz/daemon/host/platform/db/create-image';
import type { ImpDatabase } from '@impz/daemon/host/platform/db/open-database';
import { buildImagePaths } from '@impz/daemon/host/vm/storage/build-imp-paths';

interface BuilderImageOptions {
  readonly db: ImpDatabase;
  readonly dataDir: string;
  readonly ref: string;
}

export function createBuilderImage(options: BuilderImageOptions): Promise<ImageRecord> {
  const rootfs = 'rootfs';
  const digest = `sha256:${new Bun.CryptoHasher('sha256').update(rootfs).digest('hex')}`;
  const path = buildImagePaths(options.dataDir, digest).rootfs;

  // written at once, so the row is in place before impd can read a request sent after this call
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, rootfs);

  return createImage(options.db, {
    name: BUILDER_IMAGE,
    ref: options.ref,
    digest,
    sizeBytes: 6,
  });
}
