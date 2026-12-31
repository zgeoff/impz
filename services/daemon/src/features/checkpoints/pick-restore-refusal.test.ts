import { expect, test } from 'bun:test';
import { pickRestoreRefusal } from './pick-restore-refusal';

test.each([
  { state: 'running', vmID: 'vm-1' },
  { state: 'sleeping', vmID: null },
  { state: 'stopped', vmID: null },
  { state: 'error', vmID: null },
] as const)('it lets an imp that is $state with the VM $vmID take back a disk', (imp) => {
  expect(pickRestoreRefusal(imp)).toBeNull();
});

test.each([
  { state: 'creating', vmID: null, code: 'INVALID_STATE' },
  { state: 'error', vmID: 'vm-1', code: 'VM_ALIVE' },
  { state: 'stopped', vmID: 'vm-1', code: 'VM_ALIVE' },
] as const)('it answers $code for an imp that is $state with the VM $vmID', (row) => {
  expect(pickRestoreRefusal(row)).toMatchObject({ code: row.code });
});
