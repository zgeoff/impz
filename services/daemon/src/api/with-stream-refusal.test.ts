import { expect, mock, test } from 'bun:test';
import { buildRefused } from '../core/tables/refused';
import { withStreamRefusal } from './with-stream-refusal';

test('it passes each event on as the same object, and the last value', async () => {
  const picked = { fruit: 'plum' };
  const next = mock().mockResolvedValueOnce({ done: false, value: picked });

  next.mockResolvedValueOnce({ done: true, value: undefined });

  const events = withStreamRefusal({ next }, mock());

  const first = await events.next();
  const last = await events.next();

  expect(first.value).toBe(picked);
  expect(last).toStrictEqual({ done: true, value: undefined });
});

test('it ends in the error of a returned refusal', async () => {
  const next = mock().mockResolvedValue({
    done: true,
    value: buildRefused('OFFLINE', 'Unavailable'),
  });

  const events = withStreamRefusal({ next }, (refused) =>
    Promise.resolve(new Error(refused.message)),
  );

  await expect(events.next()).rejects.toThrowWithMessage(Error, 'Unavailable');
});

test('it cancels the stream while a read of it is still open', async () => {
  const cancel = mock().mockResolvedValue({ done: true, value: 'left' });
  const read = Promise.withResolvers<IteratorResult<unknown, unknown>>();
  const events = withStreamRefusal({ next: () => read.promise, return: cancel }, mock());
  const reading = events.next();

  const ended = await events.return?.('left');

  read.resolve({ done: true, value: undefined });

  await reading;

  expect(ended).toStrictEqual({ done: true, value: 'left' });
  expect(cancel).toHaveBeenCalledWith('left');
});

test('it ends a stream that has no cancel of its own', async () => {
  const events = withStreamRefusal({ next: mock() }, mock());

  const ended = await events.return?.('left');

  expect(ended).toStrictEqual({ done: true, value: 'left' });
});
