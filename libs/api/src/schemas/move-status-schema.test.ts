import { expect, test } from 'bun:test';
import {
  MoveSendInputSchema,
  MoveStateSchema,
  MoveStatusSchema,
  WarmHostSchema,
  WarmMoveInputSchema,
  WarmMoveSchema,
} from './move-status-schema';

test.each(['sending', 'moved', 'receiving'])('#MoveStateSchema accepts the %s state', (input) => {
  expect(MoveStateSchema.safeParse(input).data).toBe(input);
});

test('#MoveStateSchema rejects the unknown state sent', () => {
  const result = MoveStateSchema.safeParse('sent');

  expect(result.error?.issues).toPartiallyContain({ path: [], code: 'invalid_value' });
});

test('#WarmHostSchema accepts a host', () => {
  const payload = {
    firecrackerVersion: '1.12.0',
    snapshotVersion: '6.0.0',
    hostKernel: '6.6.87',
    cpuModel: 'AMD EPYC',
    cpuFlags: 'avx2 sse4_2',
    dataDir: '/data',
    storage: 'xfs',
    subnet: '10.0.0.0/16',
    slotCount: 64,
    brokerPort: 7443,
    dns: ['1.1.1.1'],
  } as const;

  expect(WarmHostSchema.safeParse(payload).data).toStrictEqual(payload);
});

test('#WarmHostSchema rejects a storage outside the storage list', () => {
  const result = WarmHostSchema.safeParse({
    firecrackerVersion: '1.12.0',
    snapshotVersion: '6.0.0',
    hostKernel: '6.6.87',
    cpuModel: 'AMD EPYC',
    cpuFlags: 'avx2 sse4_2',
    dataDir: '/data',
    storage: 'btrfs',
    subnet: '10.0.0.0/16',
    slotCount: 64,
    brokerPort: 7443,
    dns: ['1.1.1.1'],
  });

  expect(result.error?.issues).toPartiallyContain({ path: ['storage'], code: 'invalid_value' });
});

test('#WarmHostSchema rejects a zero slot count', () => {
  const result = WarmHostSchema.safeParse({
    firecrackerVersion: '1.12.0',
    snapshotVersion: '6.0.0',
    hostKernel: '6.6.87',
    cpuModel: 'AMD EPYC',
    cpuFlags: 'avx2 sse4_2',
    dataDir: '/data',
    storage: 'xfs',
    subnet: '10.0.0.0/16',
    slotCount: 0,
    brokerPort: 7443,
    dns: ['1.1.1.1'],
  });

  expect(result.error?.issues).toPartiallyContain({ path: ['slotCount'], code: 'too_small' });
});

test('#WarmHostSchema rejects a zero broker port', () => {
  const result = WarmHostSchema.safeParse({
    firecrackerVersion: '1.12.0',
    snapshotVersion: '6.0.0',
    hostKernel: '6.6.87',
    cpuModel: 'AMD EPYC',
    cpuFlags: 'avx2 sse4_2',
    dataDir: '/data',
    storage: 'xfs',
    subnet: '10.0.0.0/16',
    slotCount: 64,
    brokerPort: 0,
    dns: ['1.1.1.1'],
  });

  expect(result.error?.issues).toPartiallyContain({ path: ['brokerPort'], code: 'too_small' });
});

test('#WarmMoveSchema accepts the side of a move that a sleeping imp sends', () => {
  const payload = {
    slot: 3,
    egressMode: 'open',
    snapshot: {
      firecrackerVersion: '1.12.0',
      snapshotVersion: '6.0.0',
      hostKernel: '6.6.87',
      cpuModel: 'AMD EPYC',
      cpuFlags: 'avx2',
      ipv6Prefix: null,
    },
    host: {
      dataDir: '/data',
      storage: 'zfs',
      subnet: '10.0.0.0/16',
      brokerPort: 7443,
      dns: ['1.1.1.1'],
    },
  } as const;

  expect(WarmMoveSchema.safeParse(payload).data).toStrictEqual(payload);
});

test('#WarmMoveSchema accepts a snapshot from an impd before the CPU was recorded', () => {
  const payload = {
    slot: 3,
    egressMode: 'open',
    snapshot: {
      firecrackerVersion: '1.12.0',
      snapshotVersion: '6.0.0',
      hostKernel: '6.6.87',
      cpuModel: null,
      cpuFlags: null,
      ipv6Prefix: null,
    },
    host: {
      dataDir: '/data',
      storage: 'zfs',
      subnet: '10.0.0.0/16',
      brokerPort: 7443,
      dns: ['1.1.1.1'],
    },
  } as const;

  expect(WarmMoveSchema.safeParse(payload).data).toStrictEqual(payload);
});

test('#WarmMoveSchema rejects a negative slot', () => {
  const result = WarmMoveSchema.safeParse({
    slot: -1,
    egressMode: 'open',
    snapshot: {
      firecrackerVersion: '1.12.0',
      snapshotVersion: '6.0.0',
      hostKernel: '6.6.87',
      cpuModel: 'AMD EPYC',
      cpuFlags: 'avx2',
      ipv6Prefix: null,
    },
    host: {
      dataDir: '/data',
      storage: 'zfs',
      subnet: '10.0.0.0/16',
      brokerPort: 7443,
      dns: ['1.1.1.1'],
    },
  });

  expect(result.error?.issues).toPartiallyContain({ path: ['slot'], code: 'too_small' });
});

test('#WarmMoveSchema rejects a host storage outside the storage list', () => {
  const result = WarmMoveSchema.safeParse({
    slot: 3,
    egressMode: 'open',
    snapshot: {
      firecrackerVersion: '1.12.0',
      snapshotVersion: '6.0.0',
      hostKernel: '6.6.87',
      cpuModel: 'AMD EPYC',
      cpuFlags: 'avx2',
      ipv6Prefix: null,
    },
    host: {
      dataDir: '/data',
      storage: 'btrfs',
      subnet: '10.0.0.0/16',
      brokerPort: 7443,
      dns: ['1.1.1.1'],
    },
  });

  expect(result.error?.issues).toPartiallyContain({
    path: ['host', 'storage'],
    code: 'invalid_value',
  });
});

test('#MoveStatusSchema accepts a move over a set on its sender', () => {
  const payload = {
    state: 'sending',
    set: {
      ticketId: 'ticket-1',
      phase: 'open',
      outcome: null,
      peer: 'host:0123456789abcdef0123456789abcdef',
    },
  } as const;

  expect(MoveStatusSchema.safeParse(payload).data).toStrictEqual(payload);
});

test('#MoveStatusSchema accepts no move', () => {
  expect(MoveStatusSchema.safeParse({ state: null }).data).toStrictEqual({ state: null });
});

test('#MoveStatusSchema rejects a state outside the state list', () => {
  const result = MoveStatusSchema.safeParse({ state: 'sent' });

  expect(result.error?.issues).toPartiallyContain({ path: ['state'], code: 'invalid_value' });
});

test.each([
  { label: 'a host name', input: { name: 'example', to: 'cobalt' } },
  {
    label: 'a host issuer',
    input: { name: 'example', to: 'host:0123456789abcdef0123456789abcdef' },
  },
])('#MoveSendInputSchema accepts $label', (row) => {
  expect(MoveSendInputSchema.safeParse(row.input).data).toStrictEqual(row.input);
});

test.each([
  { label: 'a URL with no ticket', input: { name: 'example', to: 'http://100.64.0.2:7070' } },
  {
    label: 'the input of a stream move',
    input: { name: 'example', to: 'http://100.64.0.2:7070', ticket: 'id.secret' },
  },
  {
    label: 'the input of a stream move that names its peer',
    input: { name: 'example', to: 'host:0123456789abcdef0123456789abcdef', ticket: 'id.secret' },
  },
  { label: 'an uppercase host name', input: { name: 'example', to: 'Cobalt' } },
])('#MoveSendInputSchema rejects $label', (row) => {
  expect(MoveSendInputSchema.safeParse(row.input).success).toBe(false);
});

function setupTest() {
  const move = {
    slot: 0,
    egressMode: 'open',
    snapshot: {
      firecrackerVersion: '1',
      snapshotVersion: '1',
      hostKernel: '6',
      cpuModel: null,
      cpuFlags: null,
      ipv6Prefix: null,
    },
    host: { dataDir: '/d', storage: 'xfs', subnet: 's', brokerPort: 1, dns: [] },
  };

  return {
    move,
    withExtra: {
      move: { ...move, extra: 1 },
      snapshot: { ...move, snapshot: { ...move.snapshot, extra: 1 } },
      host: { ...move, host: { ...move.host, extra: 1 } },
    },
  };
}

test('#WarmMoveInputSchema accepts a move that defines every key', () => {
  const ctx = setupTest();

  expect(WarmMoveInputSchema.safeParse(ctx.move).success).toBe(true);
});

test.each([
  { label: 'the move', key: 'move' as const },
  { label: 'its snapshot', key: 'snapshot' as const },
  { label: 'its host', key: 'host' as const },
])('#WarmMoveInputSchema refuses a key of $label that it does not define', (row) => {
  const ctx = setupTest();

  expect(WarmMoveInputSchema.safeParse(ctx.withExtra[row.key]).success).toBe(false);
  expect(WarmMoveSchema.safeParse(ctx.withExtra[row.key]).success).toBe(true);
});
