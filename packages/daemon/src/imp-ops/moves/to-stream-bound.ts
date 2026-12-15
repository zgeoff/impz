// what a stream may take past its estimate: a tenth more, and a fixed margin for a small disk
const STREAM_MARGIN_BYTES = 64 * 1024 * 1024;

// The most bytes that a sender offers for the `zfs send` stream of a disk whose `zfs send -nP`
// estimate is this. The receiver holds the room for it, and the capture refuses a longer stream.
export function toStreamBound(estimateBytes: number): number {
  return Math.ceil(estimateBytes * 1.1) + STREAM_MARGIN_BYTES;
}
