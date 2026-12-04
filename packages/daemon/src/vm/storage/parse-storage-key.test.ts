import { expect, test } from 'bun:test';
import { parseStorageKey } from './parse-storage-key';

test.each([
  { key: 'img-0193', parsed: { kind: 'artifact', key: 'img-0193' } },
  { key: 'cp-0193', parsed: { kind: 'artifact', key: 'cp-0193' } },
  { key: 'new-op1', parsed: { kind: 'artifact', key: 'new-op1' } },
  { key: 'sha256:abcd', parsed: { kind: 'legacy-image', digest: 'sha256:abcd' } },
  { key: 'imp-build-abcd', parsed: { kind: 'legacy-image', digest: 'imp-build-abcd' } },
  { key: 'imp-0193-aa', parsed: { kind: 'legacy-image', digest: 'imp-0193-aa' } },
  {
    key: 'imp-id-1/cp-abc234',
    parsed: { kind: 'legacy-checkpoint', impId: 'imp-id-1', checkpointId: 'cp-abc234' },
  },
  { key: 'imp-id-1/sleep', parsed: { kind: 'legacy-sleep', impId: 'imp-id-1' } },
  {
    key: 'imp-id-1/new-0193aaaa',
    parsed: { kind: 'sleep-stage', impId: 'imp-id-1', operationId: '0193aaaa' },
  },
  { key: 'templates/abc123', parsed: { kind: 'legacy-template', key: 'abc123' } },
  {
    key: 'templates/.build-0193aaaa',
    parsed: { kind: 'legacy-template', key: '.build-0193aaaa' },
  },
  {
    key: 'templates/new-0193aaaa',
    parsed: { kind: 'template-stage', buildId: '0193aaaa' },
  },
])('#parseStorageKey reads $key as $parsed.kind', (row) => {
  expect(parseStorageKey(row.key)).toStrictEqual(row.parsed);
});

test.each([
  { key: '' },
  { key: '..' },
  { key: '../victim' },
  { key: 'a/../b' },
  { key: 'a/b/c' },
  { key: 'templates/..' },
  { key: 'templates/.' },
  { key: 'templates/..hidden' },
  { key: 'imp-id-1/.cp-hidden' },
  { key: '/etc' },
  { key: 'a/' },
  { key: 'sha256:../x' },
  { key: 'sha256:a/b' },
  { key: 'key with space' },
  { key: '-rf' },
])('#parseStorageKey refuses $key', (row) => {
  expect(() => parseStorageKey(row.key)).toThrow();
});
