// Reads a stream of chunks in the lengths that the caller asks for. A read past the end answers the
// bytes that are left, and none after that.
export function createByteReader(source: AsyncIterable<Uint8Array>) {
  const iterator = source[Symbol.asyncIterator]();

  let held: Uint8Array = new Uint8Array();

  return {
    read: async (length: number): Promise<Uint8Array> => {
      const chunks: Uint8Array[] = [held];
      let heldBytes = held.byteLength;

      while (heldBytes < length) {
        const next = await iterator.next();

        if (next.done === true) {
          break;
        }

        chunks.push(next.value);

        heldBytes += next.value.byteLength;
      }

      const bytes = chunks.length === 1 ? held : Buffer.concat(chunks);

      held = bytes.subarray(length);

      return bytes.subarray(0, length);
    },
    close: async (): Promise<void> => {
      await iterator.return?.();
    },
  };
}
