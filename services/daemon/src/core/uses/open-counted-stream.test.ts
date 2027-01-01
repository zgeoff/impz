import { expect, mock, test } from 'bun:test';
import { buildRefused } from '../tables/refused';
import { openCountedStream } from './open-counted-stream';

function setupTest() {
  const stream = { id: 'stream-1', close: mock(() => {}) };

  return { guest: { end: mock(() => {}) }, stream, leaving: new AbortController() };
}

test('it holds the use while the stream is open, and lets it go as the stream closes', async () => {
  const ctx = setupTest();

  const opened = await openCountedStream(ctx.guest, () => Promise.resolve(ctx.stream));

  const whileOpen = ctx.guest.end.mock.calls.length;

  if ('close' in opened) {
    opened.close();
  }

  expect({
    whileOpen,
    ended: ctx.guest.end.mock.calls.length,
    closed: ctx.stream.close.mock.calls.length,
  }).toStrictEqual({ whileOpen: 0, ended: 1, closed: 1 });
});

test('it lets the use go and answers the refusal of a stream that the guest refused', async () => {
  const ctx = setupTest();
  const refused = buildRefused('DIAL_FAILED', 'nothing listens there');

  const opened = await openCountedStream(ctx.guest, () => Promise.resolve(refused));

  expect(opened).toBe(refused);
  expect(ctx.guest.end).toHaveBeenCalledTimes(1);
});

test('it lets the use go when the stream fails to open', async () => {
  const ctx = setupTest();

  await expect(
    openCountedStream(ctx.guest, () => Promise.reject(new Error('the agent is gone'))),
  ).rejects.toThrowWithMessage(Error, 'the agent is gone');

  expect(ctx.guest.end).toHaveBeenCalledTimes(1);
});

test('it closes a stream that opens after its caller left', async () => {
  const ctx = setupTest();

  const opening = openCountedStream(
    ctx.guest,
    () => {
      ctx.leaving.abort(new Error('the caller left'));

      return Promise.resolve(ctx.stream);
    },
    ctx.leaving.signal,
  );

  await expect(opening).rejects.toThrowWithMessage(Error, 'the caller left');

  expect(ctx.stream.close).toHaveBeenCalledTimes(1);
  expect(ctx.guest.end).toHaveBeenCalledTimes(1);
});

test('it opens nothing for a caller that left before', async () => {
  const ctx = setupTest();
  const open = mock(() => Promise.resolve(ctx.stream));

  ctx.leaving.abort(new Error('the caller left'));

  await expect(openCountedStream(ctx.guest, open, ctx.leaving.signal)).rejects.toThrowWithMessage(
    Error,
    'the caller left',
  );

  expect(open).not.toHaveBeenCalled();
  expect(ctx.guest.end).toHaveBeenCalledTimes(1);
});
