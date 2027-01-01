import { applyDeltaStream } from './apply-delta-stream';

interface ApplyDiskDeltaOptions {
  readonly delta: string;
  readonly target: string;
  readonly diskBytes: number;
}

// Applies the delta that a file holds, as it would come from a stream.
export function applyDiskDelta(options: Readonly<ApplyDiskDeltaOptions>): Promise<number> {
  return applyDeltaStream({ ...options, delta: Bun.file(options.delta).stream() });
}
