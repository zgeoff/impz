import { expect, test } from 'bun:test';
import { buildMockLeaseHolder } from './build-mock-lease-holder';

test('it owns the leases stored under the ID it is given', () => {
  const holder = buildMockLeaseHolder('ssh:SHA256:abc', 'desk');

  expect(holder).toStrictEqual({
    storedID: 'key:SHA256:abc',
    display: 'desk',
    isOwnerOf: expect.any(Function),
  });

  expect(holder.isOwnerOf('key:SHA256:abc')).toBeTrue();
});
