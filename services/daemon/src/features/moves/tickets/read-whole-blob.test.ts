import { expect, test } from 'bun:test';
import { buildRefused } from '../../../core/tables/refused';
import type { Refused } from '../../../core/tables/refused';
import { readWholeBlob } from './read-whole-blob';

function setupTest() {
  const stopping = new AbortController();

  // the byte that each read began at
  const from: number[] = [];
  const waits: number[] = [];

  return {
    stopping,
    from,
    waits,

    // a read that brings the text and then breaks
    buildCutStream: (text: string): ReadableStream<Uint8Array> => {
      const parts = text === '' ? [] : [text];

      return new ReadableStream({
        pull: (controller) => {
          const part = parts.shift();

          if (part === undefined) {
            controller.error(new Error('the connection broke'));
          } else {
            controller.enqueue(new TextEncoder().encode(part));
          }
        },
      });
    },

    // reads the blob `a long blob` from the bodies that the source answers with
    readText: async (answer: (fromByte: number) => ReadableStream<Uint8Array> | Refused) => {
      const text = 'a long blob';
      const digest = `sha256:${new Bun.CryptoHasher('sha256').update(text).digest('hex')}`;

      const source = {
        open: (fromByte: number) => {
          from.push(fromByte);

          return Promise.resolve(answer(fromByte));
        },
        wait: (durationMs: number) => {
          waits.push(durationMs);

          return Promise.resolve();
        },
      };

      const chunks = await Array.fromAsync(
        readWholeBlob({ digest, bytes: text.length }, source, stopping.signal),
      );

      return Buffer.concat(chunks).toString();
    },
  };
}

test('it goes on from the byte that a cut read reached', async () => {
  const ctx = setupTest();

  const text = await ctx.readText((fromByte) =>
    ctx.buildCutStream('a long blob'.slice(fromByte, fromByte + 4)),
  );

  expect({ text, from: ctx.from, waits: ctx.waits }).toStrictEqual({
    text: 'a long blob',
    from: [0, 4, 8],
    waits: [],
  });
});

test('it keeps the bytes that it has while the source is away, and waits longer each time', async () => {
  const ctx = setupTest();
  const answers = ['a long', '', '', '', '', ' blob'];

  const text = await ctx.readText(() => ctx.buildCutStream(answers.shift() ?? ''));

  expect({ text, from: ctx.from, waits: ctx.waits }).toStrictEqual({
    text: 'a long blob',
    from: [0, 6, 6, 6, 6, 6],
    waits: [1000, 2000, 4000, 8000],
  });
});

test('it refuses bytes that are not the ones that the digest names', async () => {
  const ctx = setupTest();
  const reading = ctx.readText(() => ctx.buildCutStream('another blo'));

  await expect(reading).rejects.toMatchObject({ refused: { code: 'FILES_DIFFER' } });
});

test('it refuses a blob that runs past its length', async () => {
  const ctx = setupTest();
  const reading = ctx.readText(() => ctx.buildCutStream('a long blob and more'));

  await expect(reading).rejects.toMatchObject({ refused: { code: 'FILES_DIFFER' } });
});

test('it fails with the reason of the last read after ten reads that bring no byte', async () => {
  const ctx = setupTest();
  const reading = ctx.readText(() => ctx.buildCutStream(''));

  await expect(reading).rejects.toThrow('the connection broke');

  expect(ctx.from).toHaveLength(10);
});

test('it stops at a refusal of the source, and keeps its code', async () => {
  const ctx = setupTest();
  const refused = buildRefused('CONFLICT', 'the move ended');

  await expect(ctx.readText(() => refused)).rejects.toMatchObject({ refused });
});

test('it asks for no more bytes once impd stops', async () => {
  const ctx = setupTest();

  const reading = ctx.readText(() => {
    ctx.stopping.abort();

    return ctx.buildCutStream('a l');
  });

  await expect(reading).rejects.toThrow();

  expect(ctx.from).toStrictEqual([0]);
});
