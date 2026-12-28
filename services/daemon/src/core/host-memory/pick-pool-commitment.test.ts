import { expect, test } from 'bun:test';
import { pickPoolCommitment } from './pick-pool-commitment';

test.each([
  {
    title: 'learns an unread guest from the larger of plugged and requested',
    currentMib: null,
    pluggedMib: 128,
    requestedMib: 384,
    heldMib: 0,
    expected: 640,
  },
  {
    title: 'learns an unread guest at the pages it holds where those are more',
    currentMib: null,
    pluggedMib: 0,
    requestedMib: 0,
    heldMib: 512,
    expected: 512,
  },
  {
    title: 'keeps the promise while an unplug has not settled',
    currentMib: 768,
    pluggedMib: 256,
    requestedMib: 0,
    heldMib: 0,
    expected: 768,
  },
  {
    title: 'keeps the promise of a settled unplug while the guest still holds more pages',
    currentMib: 768,
    pluggedMib: 0,
    requestedMib: 0,
    heldMib: 384,
    expected: 768,
  },
  {
    title: 'lowers the promise once a settled unplug fits the pages the guest holds',
    currentMib: 768,
    pluggedMib: 0,
    requestedMib: 0,
    heldMib: 256,
    expected: 256,
  },
  {
    title: 'settles a plug that stalled at what the guest has plugged',
    currentMib: 768,
    pluggedMib: 128,
    requestedMib: 128,
    heldMib: 300,
    expected: 384,
  },
  {
    title: 'learns nothing of an unread guest whose cap does not reach it',
    currentMib: null,
    pluggedMib: 0,
    requestedMib: 0,
    heldMib: null,
    expected: null,
  },
  {
    title: 'keeps the promise of a guest whose cap does not reach it',
    currentMib: 768,
    pluggedMib: 0,
    requestedMib: 0,
    heldMib: null,
    expected: 768,
  },
])('it $title', (row) => {
  const committedMib = pickPoolCommitment(row.currentMib, {
    baseMib: 256,
    pluggedMib: row.pluggedMib,
    requestedMib: row.requestedMib,
    heldMib: row.heldMib,
  });

  expect(committedMib).toBe(row.expected);
});
