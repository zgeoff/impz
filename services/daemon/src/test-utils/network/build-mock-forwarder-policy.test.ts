import { expect, test } from 'bun:test';
import { buildMockForwarderPolicy } from './build-mock-forwarder-policy';

test('it builds a policy that names no lease', () => {
  expect(buildMockForwarderPolicy()).toMatchObject({ leases: [], peerGroups: [], grants: [] });
});

test('it takes each field that a test gives', () => {
  expect(buildMockForwarderPolicy({ resolverPort: 53 }).resolverPort).toBe(53);
});
