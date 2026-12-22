import { expect, test } from 'bun:test';
import { createMemoryArtifactRepository } from './create-memory-artifact-repository';
import { createStoppingArtifactRepository } from './create-stopping-artifact-repository';

test('it passes the calls before its limit through and stops the next one', async () => {
  const memory = createMemoryArtifactRepository();

  const signal = new AbortController().signal;
  const stopped = new Error('stopped');

  const repository = createStoppingArtifactRepository(
    memory.repository,
    'putIndex',
    () => Promise.reject(stopped),
    1,
  );

  const index = {
    schemaVersion: 2,
    mediaType: 'application/vnd.oci.image.index.v1+json',
    manifests: [],
    annotations: {},
  } as const;

  await repository.putIndex('first', index, signal, 'set:test');

  const second = repository.putIndex('second', index, signal, 'set:test');

  await expect(second).rejects.toBe(stopped);

  const stored = await memory.repository.readIndex('first', signal);

  expect(stored).toStrictEqual(index);
});
