import { expect, test } from 'bun:test';
import { findBaseIndexProblem } from './find-base-index-problem';

test('#findBaseIndexProblem finds none in an index of exactly the two checked images', () => {
  const checked = { x86_64: `sha256:${'a'.repeat(64)}`, arm64: `sha256:${'b'.repeat(64)}` };

  const raw = JSON.stringify({
    manifests: [
      { digest: checked.arm64, platform: { os: 'linux', architecture: 'arm64' } },
      { digest: checked.x86_64, platform: { os: 'linux', architecture: 'amd64' } },
    ],
  });

  expect(findBaseIndexProblem(raw, checked)).toBeNull();
});

test('#findBaseIndexProblem names an index that holds an image no runner checked', () => {
  const checked = { x86_64: `sha256:${'a'.repeat(64)}`, arm64: `sha256:${'b'.repeat(64)}` };

  const raw = JSON.stringify({
    manifests: [
      { digest: checked.x86_64, platform: { os: 'linux', architecture: 'amd64' } },
      { digest: `sha256:${'c'.repeat(64)}`, platform: { os: 'linux', architecture: 'arm64' } },
    ],
  });

  expect(findBaseIndexProblem(raw, checked)).toBe(
    `the index holds [linux/amd64 ${checked.x86_64}, linux/arm64 sha256:${'c'.repeat(64)}], want [linux/amd64 ${checked.x86_64}, linux/arm64 ${checked.arm64}]`,
  );
});

test('#findBaseIndexProblem names an index with one image for one architecture', () => {
  const checked = { x86_64: `sha256:${'a'.repeat(64)}`, arm64: `sha256:${'b'.repeat(64)}` };

  const raw = JSON.stringify({
    manifests: [{ digest: checked.x86_64, platform: { os: 'linux', architecture: 'amd64' } }],
  });

  expect(findBaseIndexProblem(raw, checked)).toStartWith('the index holds [linux/amd64 ');
});

test('#findBaseIndexProblem names a digest under the wrong platform', () => {
  const checked = { x86_64: `sha256:${'a'.repeat(64)}`, arm64: `sha256:${'b'.repeat(64)}` };

  const raw = JSON.stringify({
    manifests: [
      { digest: checked.x86_64, platform: { os: 'linux', architecture: 'arm64' } },
      { digest: checked.arm64, platform: { os: 'linux', architecture: 'amd64' } },
    ],
  });

  expect(findBaseIndexProblem(raw, checked)).toStartWith('the index holds [');
});

test('#findBaseIndexProblem names a single image manifest, which is no index', () => {
  const checked = { x86_64: `sha256:${'a'.repeat(64)}`, arm64: `sha256:${'b'.repeat(64)}` };

  expect(findBaseIndexProblem('{"layers":[]}', checked)).toBe('the index has no manifests');
});

test('#findBaseIndexProblem names an answer that is not JSON', () => {
  const checked = { x86_64: `sha256:${'a'.repeat(64)}`, arm64: `sha256:${'b'.repeat(64)}` };

  expect(findBaseIndexProblem('not found', checked)).toBe('the index is not JSON');
});

test.each([
  ['windows', { os: 'windows', architecture: 'amd64' }],
  ['no os', { architecture: 'amd64' }],
  ['no platform', undefined],
])(
  '#findBaseIndexProblem names an entry with %s, which a Linux client cannot select',
  (_label, platform) => {
    const checked = { x86_64: `sha256:${'a'.repeat(64)}`, arm64: `sha256:${'b'.repeat(64)}` };

    const raw = JSON.stringify({
      manifests: [
        { digest: checked.x86_64, platform },
        { digest: checked.arm64, platform: { os: 'linux', architecture: 'arm64' } },
      ],
    });

    expect(findBaseIndexProblem(raw, checked)).toStartWith('the index holds [');
  },
);

test('#findBaseIndexProblem finds none in an index of the x86_64 image alone when only it was checked', () => {
  const checked = { x86_64: `sha256:${'a'.repeat(64)}` };

  const raw = JSON.stringify({
    manifests: [{ digest: checked.x86_64, platform: { os: 'linux', architecture: 'amd64' } }],
  });

  expect(findBaseIndexProblem(raw, checked)).toBeNull();
});

test('#findBaseIndexProblem names an arm64 image in the index of a release that checked none', () => {
  const checked = { x86_64: `sha256:${'a'.repeat(64)}` };

  const raw = JSON.stringify({
    manifests: [
      { digest: checked.x86_64, platform: { os: 'linux', architecture: 'amd64' } },
      { digest: `sha256:${'b'.repeat(64)}`, platform: { os: 'linux', architecture: 'arm64' } },
    ],
  });

  expect(findBaseIndexProblem(raw, checked)).toStartWith('the index holds [');
});
