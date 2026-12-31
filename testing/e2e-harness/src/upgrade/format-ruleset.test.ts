import { expect, test } from 'bun:test';
import { formatRuleset } from './format-ruleset';

test('it prints two hosts alike when handles, counters and the order of tables and elements differ', () => {
  const first = JSON.stringify({
    nftables: [
      { metainfo: { version: '1.0.9' } },
      { table: { family: 'ip', name: 'filter', handle: 1 } },
      { table: { family: 'inet', name: 'imp_egress', handle: 2 } },
      { set: { family: 'inet', table: 'imp_egress', handle: 3, elem: ['imp1', 'imp0'] } },
      {
        rule: {
          family: 'ip',
          table: 'filter',
          handle: 4,
          expr: [{ counter: { packets: 5, bytes: 6 } }, { drop: null }],
        },
      },
    ],
  });

  const second = JSON.stringify({
    nftables: [
      { metainfo: { version: '1.1.0' } },
      { table: { family: 'inet', name: 'imp_egress', handle: 9 } },
      { set: { family: 'inet', table: 'imp_egress', handle: 8, elem: ['imp0', 'imp1'] } },
      { table: { family: 'ip', name: 'filter', handle: 7 } },
      {
        rule: {
          family: 'ip',
          table: 'filter',
          handle: 6,
          expr: [{ counter: { packets: 0, bytes: 0 } }, { drop: null }],
        },
      },
    ],
  });

  expect(formatRuleset(first)).toBe(formatRuleset(second));
});

test.each([
  {
    change: 'a drop that became an accept',
    before: '{"rule":{"family":"ip","table":"t","expr":[{"drop":null}]}}',
    after: '{"rule":{"family":"ip","table":"t","expr":[{"accept":null}]}}',
  },
  {
    change: 'two rules that changed places',
    before:
      '{"rule":{"family":"ip","table":"t","chain":"a"}},{"rule":{"family":"ip","table":"t","chain":"b"}}',
    after:
      '{"rule":{"family":"ip","table":"t","chain":"b"}},{"rule":{"family":"ip","table":"t","chain":"a"}}',
  },
  {
    change: 'an address that a set gained',
    before: '{"set":{"family":"ip","table":"t","elem":["198.51.100.7"]}}',
    after: '{"set":{"family":"ip","table":"t","elem":["198.51.100.7","203.0.113.9"]}}',
  },
])('it prints $change as a difference', (row) => {
  const before = formatRuleset(`{"nftables":[${row.before}]}`);
  const after = formatRuleset(`{"nftables":[${row.after}]}`);

  expect(after).not.toBe(before);
});

test('it refuses an entry that names no table', () => {
  expect(() => formatRuleset('{"nftables":[{"rule":null}]}')).toThrow(
    'Cannot read the nftables entry {"rule":null}',
  );
});
