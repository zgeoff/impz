import { expect, test } from 'bun:test';
import { createMemoryArtifactRepository } from './create-memory-artifact-repository';

test('it stores a blob by digest and reads back its bytes', async () => {
  const signal = new AbortController().signal;

  const memory = createMemoryArtifactRepository();
  const blob = { mediaType: 'application/octet-stream', digest: 'sha256:aa', sizeBytes: 3 };

  const before = await memory.repository.hasBlob(blob, signal);

  await memory.repository.putBlob(blob, new Response('abc').body ?? new ReadableStream(), signal);

  const after = await memory.repository.hasBlob(blob, signal);
  const body = await memory.repository.openBlob(blob, signal);

  const text = await new Response(body).text();

  expect({ before, after, text, puts: memory.readPuts() }).toStrictEqual({
    before: false,
    after: true,
    text: 'abc',
    puts: ['sha256:aa'],
  });
});

test('it rejects a read of a blob it lacks', async () => {
  const memory = createMemoryArtifactRepository();

  const opening = memory.repository.openBlob(
    { mediaType: 'application/octet-stream', digest: 'sha256:bb', sizeBytes: 1 },
    new AbortController().signal,
  );

  await expect(opening).rejects.toThrow('the repository has no blob sha256:bb');
});
