import { expect, test } from 'bun:test';
import { ImpdError } from '../platform/errors/impd-error';
import { ImageError } from '../services/images/image-error';
import { makeImageCall } from './make-image-call';

test('it hands the input on and gives the result back', async () => {
  const call = makeImageCall((name: string, size: number) =>
    Promise.resolve(`${name}:${String(size)}`),
  );

  await expect(call('web', 2)).resolves.toBe('web:2');
});

test("it throws a refusal of the images service as impd's own error", async () => {
  const refusal = new ImageError('CONFLICT', {
    message: 'image web exists',
    data: { kind: 'image', name: 'web' },
  });

  const call = makeImageCall(() => Promise.reject(refusal));

  await expect(call()).rejects.toStrictEqual(
    new ImpdError('CONFLICT', {
      message: 'image web exists',
      data: { kind: 'image', name: 'web' },
      cause: refusal,
    }),
  );
});

test('it throws any other error as it is', async () => {
  const failure = new TypeError('no such file');

  const call = makeImageCall(() => Promise.reject(failure));

  await expect(call()).rejects.toBe(failure);
});
