const STREAM_MARGIN_BYTES = 64 * 1024 * 1024;

export function toStreamBound(estimateBytes: number): number {
  return Math.ceil(estimateBytes * 1.1) + STREAM_MARGIN_BYTES;
}
