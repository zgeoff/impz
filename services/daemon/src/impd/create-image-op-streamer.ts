import { BUILD_KEEPALIVE_MS, runImageOp } from '../api/run-image-op';
import type { ImageOpStreamOptions } from '../api/run-image-op';
import type { ImpdDeps } from './impd-deps';

type StreamBoundaries = Pick<ImpdDeps, 'keepaliveMs' | 'keepaliveRepeat'> & {
  readonly clock: Pick<ImpdDeps['clock'], 'now'>;
};

type CallOptions = Omit<ImageOpStreamOptions, 'keepaliveMs' | 'now' | 'repeat'>;

// Streams an add or a build with this impd's clock and keepalive.
export function createImageOpStreamer(boundaries: Readonly<StreamBoundaries>) {
  const repeat = boundaries.keepaliveRepeat;

  return (run: Parameters<typeof runImageOp>[0], options: Readonly<CallOptions>) =>
    runImageOp(run, {
      ...options,
      now: boundaries.clock.now,
      keepaliveMs: boundaries.keepaliveMs ?? BUILD_KEEPALIVE_MS,
      ...(repeat !== undefined && { repeat }),
    });
}
