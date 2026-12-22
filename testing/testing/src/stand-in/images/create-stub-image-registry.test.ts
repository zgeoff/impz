import { expect, test } from 'bun:test';
import { createGuestExec } from '@impz/daemon/host/imps/images/builders/guest-exec';
import { createStubImageRegistry } from './create-stub-image-registry';

function setupTest() {
  return createStubImageRegistry();
}

test.each([
  { stubbed: 'registry.example:5000/tools:1', pulled: 'registry.example:5000/tools:1' },
  { stubbed: 'registry.example/tools', pulled: 'registry.example/tools:latest' },
  {
    stubbed: `registry.example/tools@sha256:${'a'.repeat(64)}`,
    pulled: `registry.example/tools@sha256:${'a'.repeat(64)}`,
  },
])('it pulls $pulled once $stubbed is stubbed', async (row) => {
  const registry = setupTest();

  registry.stubImage(row.stubbed, { digest: `sha256:${'a'.repeat(64)}` });

  const exec = createGuestExec(registry.openBuilderExec);

  const result = await exec(['docker', 'pull', '--quiet', row.pulled], {
    signal: new AbortController().signal,
  });

  expect(result.exitCode).toBe(0);
});

test('it fails the pull of a reference that no test stubbed as a missing manifest', async () => {
  const exec = createGuestExec(setupTest().openBuilderExec);

  const result = await exec(['docker', 'pull', '--quiet', 'registry.example/none:1'], {
    signal: new AbortController().signal,
  });

  expect(result).toMatchObject({
    exitCode: 1,
    stderr: expect.stringContaining('manifest unknown'),
  });
});

test.each([
  { ref: '-x', digest: `sha256:${'a'.repeat(64)}`, message: 'is no image reference' },
  { ref: 'tools:1', digest: 'sha256:short', message: 'must be sha256: and 64 hex characters' },
  {
    ref: `tools@sha256:${'a'.repeat(64)}`,
    digest: `sha256:${'b'.repeat(64)}`,
    message: 'names another digest',
  },
])('it refuses to stub $ref at $digest', (row) => {
  const registry = setupTest();

  expect(() => {
    registry.stubImage(row.ref, { digest: row.digest });
  }).toThrow(row.message);
});
