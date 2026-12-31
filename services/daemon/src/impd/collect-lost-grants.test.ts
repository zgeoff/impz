import { expect, test } from 'bun:test';
import { collectLostGrants } from './collect-lost-grants';

test('it names each grant that the later copy lacks once, whatever list holds it', () => {
  const held = {
    grants: ['amber', 'cobalt'],
    filteredGrants: [{ secret: 'cobalt', filter: null }],
    scopedGrants: [
      {
        secret: 'copper',
        filter: null,
        scope: null,
        clientId: 'Iv1.fakeclient',
        permissions: null,
        repoPins: null,
      },
    ],
  };

  const later = { grants: [], filteredGrants: [], scopedGrants: [] };

  expect(collectLostGrants(held, later)).toStrictEqual(['amber', 'cobalt', 'copper']);
});

test('it names no grant that the later copy still has, and none that it adds', () => {
  const held = { grants: ['amber'], filteredGrants: [], scopedGrants: [] };
  const later = { grants: ['amber', 'cobalt'], filteredGrants: [], scopedGrants: [] };

  expect(collectLostGrants(held, later)).toStrictEqual([]);
});
