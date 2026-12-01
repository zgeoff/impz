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
      { digest: checked.x86_64, platform: { architecture: 'amd64' } },
      { digest: `sha256:${'c'.repeat(64)}`, platform: { architecture: 'arm64' } },
    ],
  });

  expect(findBaseIndexProblem(raw, checked)).toBe(
    `the index holds [amd64 ${checked.x86_64}, arm64 sha256:${'c'.repeat(64)}], want [amd64 ${checked.x86_64}, arm64 ${checked.arm64}]`,
  );
});

test('#findBaseIndexProblem names an index with one image for one architecture', () => {
  const checked = { x86_64: `sha256:${'a'.repeat(64)}`, arm64: `sha256:${'b'.repeat(64)}` };

  const raw = JSON.stringify({
    manifests: [{ digest: checked.x86_64, platform: { architecture: 'amd64' } }],
  });

  expect(findBaseIndexProblem(raw, checked)).toStartWith('the index holds [amd64 ');
});

test('#findBaseIndexProblem names a digest under the wrong platform', () => {
  const checked = { x86_64: `sha256:${'a'.repeat(64)}`, arm64: `sha256:${'b'.repeat(64)}` };

  const raw = JSON.stringify({
    manifests: [
      { digest: checked.x86_64, platform: { architecture: 'arm64' } },
      { digest: checked.arm64, platform: { architecture: 'amd64' } },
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
