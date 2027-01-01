import { expect, test } from 'bun:test';
import { buildIdleBuilders } from './build-idle-builders';

test('it rejects each request for a builder, and names the image', async () => {
  const asking = buildIdleBuilders().withBuilder(
    { signal: new AbortController().signal, imageName: 'web' },
    () => Promise.resolve('built'),
  );

  await expect(asking).rejects.toThrowWithMessage(Error, 'this test has no builder for web');
});
