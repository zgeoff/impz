import { expect, onTestFinished, test } from 'bun:test';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { readImageArtifact } from '../../services/images/storage/create-image';
import { runArtifactRetention } from './run-artifact-retention';

test('it removes an image artifact that lost its last name', async () => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const host = await startTestImpd(stack);
  const image = await host.createTestImage('scratch');

  await host.images.removeImage('scratch');

  await runArtifactRetention(host);

  const artifact = await readImageArtifact(host.db, image.id);

  expect(artifact).toBeUndefined();
});

test('it keeps an image artifact that has a name', async () => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const host = await startTestImpd(stack);
  const image = await host.createTestImage('kept');

  await runArtifactRetention(host);

  const artifact = await readImageArtifact(host.db, image.id);

  expect(artifact?.id).toBe(image.id);
});
