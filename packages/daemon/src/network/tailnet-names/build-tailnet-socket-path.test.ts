import { expect, test } from 'bun:test';
import { buildTailnetSocketPath } from './build-tailnet-socket-path';

test.each([
  { change: 'the ID', id: 'imp-2', service: 'svc:box' },
  { change: 'the label', id: 'imp-1', service: 'svc:crate' },
  { change: 'the prefix', id: 'imp-1', service: 'svc:dev-box' },
])('#buildTailnetSocketPath gives another path when $change differs', (row) => {
  expect(buildTailnetSocketPath('/var/lib/imp', row.id, row.service)).not.toBe(
    buildTailnetSocketPath('/var/lib/imp', 'imp-1', 'svc:box'),
  );
});

test('#buildTailnetSocketPath gives equal paths for equal inputs', () => {
  expect(buildTailnetSocketPath('/var/lib/imp', 'imp-1', 'svc:box')).toBe(
    buildTailnetSocketPath('/var/lib/imp', 'imp-1', 'svc:box'),
  );
});

test('#buildTailnetSocketPath does not join an ID and a service that run together', () => {
  expect(buildTailnetSocketPath('/d', 'a', 'svc:bc')).not.toBe(
    buildTailnetSocketPath('/d', 'ab', 'svc:c'),
  );
});

test('#buildTailnetSocketPath names a 32 hex character socket in the data dir', () => {
  expect(buildTailnetSocketPath('/var/lib/imp', 'imp-1', 'svc:box')).toMatch(
    /^\/var\/lib\/imp\/tailnet-names\/sockets\/[0-9a-f]{32}\.sock$/v,
  );
});

test('#buildTailnetSocketPath fits the 107 bytes of a Unix socket path in the default data dir', () => {
  const path = buildTailnetSocketPath('/var/lib/imp', crypto.randomUUID(), `svc:${'a'.repeat(63)}`);

  expect(Buffer.byteLength(path)).toBeLessThanOrEqual(107);
});
