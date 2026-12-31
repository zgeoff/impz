import { expect, test } from 'bun:test';
import { pickMemoryMatch } from './pick-memory-match';

test.each([null, 'v_1'])(
  'it discards the spent memory of a sleeping imp when impd stopped the VM %p',
  (stoppedVMID) => {
    const picked = pickMemoryMatch(
      { state: 'sleeping', vmId: null },
      { isSpent: true, stoppedVMID },
    );

    expect(picked).toStrictEqual({ kind: 'discard' });
  },
);

test.each([
  {
    name: 'a sleeping imp with no VM',
    imp: { state: 'sleeping', vmId: null },
    stoppedVMID: null,
    match: { kind: 'keep', releasesHold: true, stampsDisk: false },
  },
  {
    name: 'a sleeping imp whose unnamed VM impd stopped',
    imp: { state: 'sleeping', vmId: null },
    stoppedVMID: 'v_1',
    match: { kind: 'keep', releasesHold: true, stampsDisk: true },
  },
  {
    name: 'a stopped imp whose unnamed VM impd stopped',
    imp: { state: 'stopped', vmId: null },
    stoppedVMID: 'v_1',
    match: { kind: 'keep', releasesHold: false, stampsDisk: true },
  },
  {
    name: 'a running imp that names another VM than the one impd stopped',
    imp: { state: 'running', vmId: 'v_2' },
    stoppedVMID: 'v_1',
    match: { kind: 'keep', releasesHold: false, stampsDisk: false },
  },
  {
    name: 'a stopped imp with no VM',
    imp: { state: 'stopped', vmId: null },
    stoppedVMID: null,
    match: { kind: 'keep', releasesHold: false, stampsDisk: false },
  },
] as const)('it picks $match for $name', (row) => {
  const picked = pickMemoryMatch(row.imp, { isSpent: false, stoppedVMID: row.stoppedVMID });

  expect(picked).toStrictEqual(row.match);
});
