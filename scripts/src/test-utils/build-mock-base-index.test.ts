import { expect, test } from 'bun:test';
import { buildMockBaseIndex } from './build-mock-base-index';

test('it builds an index whose entries are for linux unless an entry names another os', () => {
  const index = buildMockBaseIndex([
    { digest: 'sha256:a', arch: 'amd64' },
    { digest: 'sha256:b', arch: 'arm64', os: 'windows' },
  ]);

  expect(JSON.parse(index)).toStrictEqual({
    manifests: [
      { digest: 'sha256:a', platform: { os: 'linux', architecture: 'amd64' } },
      { digest: 'sha256:b', platform: { os: 'windows', architecture: 'arm64' } },
    ],
  });
});
