import { expect, test } from 'bun:test';
import { createRouteMessages } from './create-route-messages';

test('it waits at one MiB until the receiver consumes a frame', async () => {
  const incoming = createRouteMessages();

  const frame = new Uint8Array(1024 ** 2 - 2);

  await incoming.send(frame);

  frame[0] = 7;

  const sent = incoming.send('á');

  const pending = await Promise.race([sent, Promise.resolve('waiting')]);
  const first = await incoming.messages.next();

  await sent;

  const second = await incoming.messages.next();

  incoming.close();

  expect(pending).toBe('waiting');
  expect(first.value).toBeInstanceOf(Uint8Array);
  expect(first.value).toMatchObject({ 0: 0 });
  expect(second.value).toBe('á');

  const last = await incoming.messages.next();

  expect(last).toStrictEqual({ done: true, value: undefined });
});

test('it wakes a stalled writer when the receiver closes', async () => {
  const incoming = createRouteMessages();
  const sent = incoming.send(new Uint8Array(1024 ** 2));

  incoming.close();

  await expect(sent).resolves.toBeUndefined();
  await expect(incoming.send('late')).rejects.toThrow('closed');
});

test('it bounds the number of unread zero-byte frames', async () => {
  const incoming = createRouteMessages();
  const writes = Array.from({ length: 1024 }, () => incoming.send(''));
  const full = incoming.isFull();

  incoming.close();

  expect(full).toBe(true);

  await Promise.all(writes);
});
