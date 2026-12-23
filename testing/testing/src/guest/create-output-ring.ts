export interface OutputRing {
  // the offsets of the first byte it holds and of the byte after the last
  readonly start: () => number;
  readonly end: () => number;
  readonly write: (bytes: Uint8Array) => void;

  // everything from the offset on, which must lie from start to end
  readonly readFrom: (offset: number) => Uint8Array;

  // drops the oldest bytes past the limit, and none from the offset on
  readonly trim: (keptOffset: number) => void;
}

// The last bytes of a session's output, after agent/internal/feature/session/ring.go.
export function createOutputRing(limit: number): OutputRing {
  const state = { bytes: Buffer.alloc(0), end: 0 };
  const start = (): number => state.end - state.bytes.length;

  return {
    start,
    end: () => state.end,
    write: (bytes) => {
      state.bytes = Buffer.concat([state.bytes, bytes]);
      state.end += bytes.byteLength;
    },
    readFrom: (offset) => state.bytes.subarray(offset - start()),
    trim: (keptOffset) => {
      const first = Math.max(start(), Math.min(state.end - limit, keptOffset));

      state.bytes = state.bytes.subarray(first - start());
    },
  };
}
