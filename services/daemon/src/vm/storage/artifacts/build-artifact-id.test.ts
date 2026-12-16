import { expect, test } from 'bun:test';
import { buildArtifactID } from './build-artifact-id';

test.each([
  { kind: 'image' as const, prefix: 'img' },
  { kind: 'template' as const, prefix: 'tpl' },
  { kind: 'checkpoint' as const, prefix: 'cp' },
  { kind: 'sleep' as const, prefix: 'sl' },
  { kind: 'boot-template' as const, prefix: 'bt' },
])('#buildArtifactID gives a $kind the prefix $prefix and a UUIDv7', (row) => {
  expect(buildArtifactID(row.kind, Date.UTC(2026, 0, 1))).toMatch(
    new RegExp(
      `^${row.prefix}-[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$`,
      'u',
    ),
  );
});

test('#buildArtifactID gives two artifacts made at once different IDs', () => {
  const at = Date.UTC(2026, 0, 1);

  expect(buildArtifactID('image', at)).not.toBe(buildArtifactID('image', at));
});
