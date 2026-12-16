import { expect, test } from 'bun:test';
import { countTicketLengths, readTicketWarm } from './move-ticket-warm';

function setupTest() {
  const warm = {
    vmstateBytes: 1000,
    memBytes: 8192,
    driveSha256: 'd'.repeat(64),
    driveBytes: 5000,
    isDriveNeeded: true,
  };

  return { warm };
}

test('#countTicketLengths counts only the disk for a cold ticket', () => {
  expect(countTicketLengths(4096, null)).toBe(4096);
});

test('#countTicketLengths adds the memory and the drive that the set carries', () => {
  const ctx = setupTest();

  expect(countTicketLengths(4096, ctx.warm)).toBe(4096 + 1000 + 8192 + 5000);
});

test('#countTicketLengths leaves the drive out when this host held it at open', () => {
  const ctx = setupTest();

  expect(countTicketLengths(4096, { ...ctx.warm, isDriveNeeded: false })).toBe(4096 + 1000 + 8192);
});

test('#readTicketWarm reads the record that a warm ticket stores, and null for a cold one', () => {
  const ctx = setupTest();

  expect([
    readTicketWarm({ warm: JSON.stringify(ctx.warm) }),
    readTicketWarm({ warm: null }),
  ]).toStrictEqual([ctx.warm, null]);
});
