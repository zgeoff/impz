import { expect, test } from 'bun:test';
import { pickPlatformManifestDigest } from './pick-platform-manifest-digest';

test.each([
  ['linux/amd64', `sha256:${'a'.repeat(64)}`],
  ['linux/arm64', `sha256:${'b'.repeat(64)}`],
  ['linux/riscv64', null],
] as const)('#pickPlatformManifestDigest picks the %s entry of an index', (platform, expected) => {
  const index = JSON.stringify({
    schemaVersion: 2,
    manifests: [
      { digest: `sha256:${'a'.repeat(64)}`, platform: { os: 'linux', architecture: 'amd64' } },
      {
        digest: `sha256:${'b'.repeat(64)}`,
        platform: { os: 'linux', architecture: 'arm64', variant: 'v8' },
      },
      { digest: `sha256:${'c'.repeat(64)}`, platform: { os: 'unknown', architecture: 'unknown' } },
    ],
  });

  expect(pickPlatformManifestDigest(index, `sha256:${'1'.repeat(64)}`, platform)).toBe(expected);
});

test('#pickPlatformManifestDigest gives the pulled digest for a manifest that is no index', () => {
  const manifest = JSON.stringify({ schemaVersion: 2, config: { digest: 'sha256:aa' } });

  expect(pickPlatformManifestDigest(manifest, `sha256:${'b'.repeat(64)}`, 'linux/arm64')).toBe(
    `sha256:${'b'.repeat(64)}`,
  );
});

test('#pickPlatformManifestDigest gives null for an answer that is no manifest', () => {
  expect(
    pickPlatformManifestDigest('{"manifests":"none"}', `sha256:${'1'.repeat(64)}`, 'linux/arm64'),
  ).toBeNull();
});

test('#pickPlatformManifestDigest gives null for an index that lists two variants of the platform', () => {
  const index = JSON.stringify({
    manifests: [
      {
        digest: `sha256:${'a'.repeat(64)}`,
        platform: { os: 'linux', architecture: 'arm64', variant: 'v8.1' },
      },
      {
        digest: `sha256:${'b'.repeat(64)}`,
        platform: { os: 'linux', architecture: 'arm64', variant: 'v8' },
      },
    ],
  });

  expect(pickPlatformManifestDigest(index, `sha256:${'1'.repeat(64)}`, 'linux/arm64')).toBeNull();
});
