import { expect, test } from 'bun:test';
import { buildMockWarmMove } from '../../test-utils/imp-ops/build-mock-warm-move';
import { pickSetWarmRefusal } from './pick-set-warm-refusal';
import type { SetWarmFacts } from './pick-set-warm-refusal';

function setupTest() {
  const drive = 'd'.repeat(64);

  const buildFacts = (overrides: Partial<SetWarmFacts> = {}): SetWarmFacts => {
    const meta = {
      firecrackerVersion: 'v1.17.0',
      snapshotVersion: 'v12.0.0',
      hostKernel: '6.8.0',
      guestKernel: 'a'.repeat(64),
      systemDrive: drive,
      systemDrivePath: `/var/lib/imp/system/${drive}.ext4`,
      createdAt: 1_790_000_000_000,
      memoryMib: 512,
      ramMib: 300,
    };

    return {
      slot: 3,
      ticket: {
        vmstateBytes: 1000,
        memBytes: 8192,
        driveSha256: drive,
        driveBytes: 5000,
        isDriveNeeded: true,
      },
      header: {
        move: buildMockWarmMove({ slot: 3 }),
        meta,
        vm: null,
        isDriveIncluded: true,
        link: null,
        answers: [],
      },
      ownDrivePath: `/var/lib/imp/system/${drive}.ext4`,
      artifacts: { sleep: 1, drive: 1, other: 0 },
      sleep: { meta, vmstateBytes: 1000, memBytes: 8192 },
      drive: { sha256: drive, bytes: 5000 },
      mismatches: [],
      linkRefusal: null,
      coldBootReason: null,
      ...overrides,
    };
  };

  return { drive, buildFacts };
}

test('#pickSetWarmRefusal takes a set whose memory, drive and header are the ones approved', () => {
  const ctx = setupTest();

  expect(pickSetWarmRefusal(ctx.buildFacts())).toBeNull();
});

test('#pickSetWarmRefusal takes a set that carries no drive for a ticket that needs none', () => {
  const ctx = setupTest();

  const facts = ctx.buildFacts({
    artifacts: { sleep: 1, drive: 0, other: 0 },
    drive: null,
    ticket: {
      vmstateBytes: 1000,
      memBytes: 8192,
      driveSha256: ctx.drive,
      driveBytes: 5000,
      isDriveNeeded: false,
    },
  });

  expect(pickSetWarmRefusal(facts)).toBeNull();
});

test.each([
  { cause: 'two sleep artifacts', facts: { artifacts: { sleep: 2, drive: 1, other: 0 } } },
  { cause: 'no sleep artifact', facts: { artifacts: { sleep: 0, drive: 1, other: 0 } } },
  {
    cause: 'no drive that the ticket needs',
    facts: { artifacts: { sleep: 1, drive: 0, other: 0 } },
  },
  {
    cause: 'a drive that the ticket never asked for',
    facts: { artifacts: { sleep: 1, drive: 2, other: 0 } },
  },
  { cause: 'an artifact of another kind', facts: { artifacts: { sleep: 1, drive: 1, other: 1 } } },
])('#pickSetWarmRefusal refuses a set with $cause', (row) => {
  const ctx = setupTest();

  expect(pickSetWarmRefusal(ctx.buildFacts(row.facts))).toStrictEqual({
    code: 'BAD_REQUEST',
    message: expect.stringContaining('not the memory and drive that its ticket approved'),
  });
});

test('#pickSetWarmRefusal refuses a sleep artifact whose meta is no snapshot meta', () => {
  const ctx = setupTest();
  const facts = ctx.buildFacts({ sleep: { meta: null, vmstateBytes: 1000, memBytes: 8192 } });

  expect(pickSetWarmRefusal(facts)).toStrictEqual({
    code: 'BAD_REQUEST',
    message: "the sleep artifact's meta is not a snapshot's meta",
  });
});

test('#pickSetWarmRefusal refuses the memory of a fork', () => {
  const ctx = setupTest();
  const base = ctx.buildFacts();

  const facts = ctx.buildFacts({
    sleep: {
      meta: { ...base.header.meta, fork: { machineId: 'm', sourceDiskPath: '/x' } },
      vmstateBytes: 1000,
      memBytes: 8192,
    },
  });

  expect(pickSetWarmRefusal(facts)).toStrictEqual({
    code: 'CONFLICT',
    message: 'its memory is a fork whose first wake has not run',
  });
});

test('#pickSetWarmRefusal refuses a snapshot that this host cannot load, naming each fact', () => {
  const ctx = setupTest();

  const facts = ctx.buildFacts({
    mismatches: ['the host kernel differs (6.8.0 here, 6.9.0 there)'],
  });

  expect(pickSetWarmRefusal(facts)).toStrictEqual({
    code: 'CONFLICT',
    message: 'this host cannot load the memory: the host kernel differs (6.8.0 here, 6.9.0 there)',
  });
});

test('#pickSetWarmRefusal refuses a header whose slot is not the ticket’s', () => {
  const ctx = setupTest();
  const facts = ctx.buildFacts({ slot: 4 });

  expect(pickSetWarmRefusal(facts)).toStrictEqual({
    code: 'CONFLICT',
    message: 'the ticket keeps slot 4, not slot 3',
  });
});

test('#pickSetWarmRefusal refuses a guest link that this host does not derive', () => {
  const ctx = setupTest();

  const facts = ctx.buildFacts({
    linkRefusal: 'its guest’s link 172.16.0.2/30 is not derived here',
  });

  expect(pickSetWarmRefusal(facts)).toStrictEqual({
    code: 'CONFLICT',
    message: 'this host cannot take the guest: its guest’s link 172.16.0.2/30 is not derived here',
  });
});

test('#pickSetWarmRefusal refuses an artifact meta whose memory is not the header’s', () => {
  const ctx = setupTest();
  const base = ctx.buildFacts();

  const facts = ctx.buildFacts({
    sleep: {
      meta: { ...base.header.meta, ramMib: 999 },
      vmstateBytes: 1000,
      memBytes: 8192,
    },
  });

  expect(pickSetWarmRefusal(facts)).toStrictEqual({
    code: 'BAD_REQUEST',
    message: "the sleep artifact's memory is not the header's",
  });
});

test.each([
  { cause: 'a state of another length', sleep: { vmstateBytes: 1001, memBytes: 8192 } },
  { cause: 'memory of another length', sleep: { vmstateBytes: 1000, memBytes: 8193 } },
])('#pickSetWarmRefusal refuses $cause than the ticket approved', (row) => {
  const ctx = setupTest();
  const base = ctx.buildFacts();
  const facts = ctx.buildFacts({ sleep: { meta: base.sleep.meta, ...row.sleep } });

  expect(pickSetWarmRefusal(facts)).toStrictEqual({
    code: 'BAD_REQUEST',
    message: expect.stringContaining('length that was approved'),
  });
});

test('#pickSetWarmRefusal refuses a snapshot that reopens a drive the ticket did not approve', () => {
  const ctx = setupTest();
  const base = ctx.buildFacts();

  const facts = ctx.buildFacts({
    sleep: {
      meta: { ...base.header.meta, systemDrive: 'e'.repeat(64) },
      vmstateBytes: 1000,
      memBytes: 8192,
    },
  });

  expect(pickSetWarmRefusal(facts)).toStrictEqual({
    code: 'BAD_REQUEST',
    message: 'the memory reopens a system drive that was not approved',
  });
});

test('#pickSetWarmRefusal refuses a snapshot that reopens its drive at another path', () => {
  const ctx = setupTest();
  const base = ctx.buildFacts();

  const facts = ctx.buildFacts({
    sleep: {
      meta: { ...base.header.meta, systemDrivePath: '/elsewhere/drive.ext4' },
      vmstateBytes: 1000,
      memBytes: 8192,
    },
  });

  expect(pickSetWarmRefusal(facts)).toStrictEqual({
    code: 'BAD_REQUEST',
    message: `the snapshot's drive is not at ${base.ownDrivePath}`,
  });
});

test.each([
  { cause: 'bytes that hash to another SHA-256', drive: { sha256: 'e'.repeat(64), bytes: 5000 } },
  { cause: 'a length that was not approved', drive: { sha256: 'd'.repeat(64), bytes: 5001 } },
])('#pickSetWarmRefusal refuses a system drive with $cause', (row) => {
  const ctx = setupTest();

  expect(pickSetWarmRefusal(ctx.buildFacts({ drive: row.drive }))).toStrictEqual({
    code: 'BAD_REQUEST',
    message: 'the system drive is not the one that was approved',
  });
});

test('#pickSetWarmRefusal refuses memory that cannot load here, with the reason', () => {
  const ctx = setupTest();
  const facts = ctx.buildFacts({ coldBootReason: 'the CPU flags differ' });

  expect(pickSetWarmRefusal(facts)).toStrictEqual({
    code: 'CONFLICT',
    message: 'the memory snapshot cannot load here: the CPU flags differ',
  });
});

test('#pickSetWarmRefusal refuses a VM identity whose drive is at another path', () => {
  const ctx = setupTest();
  const base = ctx.buildFacts();

  const facts = ctx.buildFacts({
    header: {
      ...base.header,
      vm: {
        arch: 'x86_64',
        firecrackerVersion: 'v1.17.0',
        snapshotVersion: 'v12.0.0',
        hostKernel: '6.8.0',
        guestKernel: 'a'.repeat(64),
        systemDrive: ctx.drive,
        systemDrivePath: '/elsewhere/drive.ext4',
        agentVersion: '1',
        bootReason: null,
      },
    },
  });

  expect(pickSetWarmRefusal(facts)).toStrictEqual({
    code: 'BAD_REQUEST',
    message: `the snapshot's drive is not at ${base.ownDrivePath}`,
  });
});
