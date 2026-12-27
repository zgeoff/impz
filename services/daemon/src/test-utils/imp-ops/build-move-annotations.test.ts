import { expect, test } from 'bun:test';
import { buildMoveAnnotations } from './build-move-annotations';

test('it writes the prior move header without empty optional grant lists', () => {
  const annotations = buildMoveAnnotations('0199a000-0000-7000-8000-000000000042', 'archive');
  const header: unknown = JSON.parse(annotations['dev.impz.move.header']);

  expect(header).toMatchObject({
    version: 1,
    imp: { id: '0199a000-0000-7000-8000-000000000042', name: 'archive', grants: [] },
  });

  expect(header).not.toHaveProperty('imp.filteredGrants');
});
