import { expect, test } from 'bun:test';
import { create } from '@bufbuild/protobuf';
import { ServiceStatusSchema } from '@impz/agent-protocol';
import { pickServiceAddressSettlement } from './pick-service-address-settlement';

test.each([
  { kind: 'add', present: true, receipt: 'current', expected: 'keep' },
  { kind: 'add', present: true, receipt: 'previous', expected: 'put back' },
  { kind: 'add', present: true, receipt: undefined, expected: 'put back' },
  { kind: 'add', present: false, receipt: undefined, expected: 'drop' },
  { kind: 'remove', present: true, receipt: 'previous', expected: 'put back' },
  { kind: 'remove', present: false, receipt: undefined, expected: 'drop' },
])(
  '#pickServiceAddressSettlement returns $expected for $kind with a service present=$present and receipt=$receipt',
  (example) => {
    const def = example.receipt === undefined ? {} : { addressAttempt: example.receipt };
    const found = example.present ? create(ServiceStatusSchema, { name: 'web', def }) : undefined;

    expect(pickServiceAddressSettlement({ kind: example.kind, attempt: 'current' }, found)).toBe(
      example.expected,
    );
  },
);
