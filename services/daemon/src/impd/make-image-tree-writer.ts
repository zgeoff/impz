import type { JsonValue } from '@impz/durable';
import type { Config } from '../config';
import type { Refused } from '../core/tables/refused';
import { startRealTimer } from '../platform/process/start-real-timer';
import { writeTarRootfs } from '../services/images/rootfs/write-tar-rootfs';
import type { ImpdDeps } from './impd-deps';

interface ImageLimits {
  readonly build: Pick<Config['build'], 'imageMaxBytes' | 'imageMaxFiles'>;
}

// Writes an image's disk from a tar, under the size limits of this host
export function makeImageTreeWriter(
  config: ImageLimits,
  deps: Readonly<Pick<ImpdDeps, 'runCommand' | 'spawn'>>,
) {
  return (
    tarPath: string,
    directory: string,
    ociConfig: JsonValue | null,
  ): Promise<Refused | null> =>
    writeTarRootfs(
      tarPath,
      directory,
      { maxBytes: config.build.imageMaxBytes, maxFiles: config.build.imageMaxFiles },
      { run: deps.runCommand, spawn: deps.spawn, startTimer: startRealTimer, config: ociConfig },
    );
}
