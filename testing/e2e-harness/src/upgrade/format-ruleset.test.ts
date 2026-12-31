import { expect, test } from 'bun:test';
import { formatRuleset } from './format-ruleset';

test.each([
  {
    part: 'the tables by name, without what nft says of itself',
    entries: [
      { metainfo: { version: '1.0.9' } },
      { table: { family: 'ip', name: 'nat' } },
      { table: { family: 'inet', name: 'imp_egress' } },
    ],
    lines: [
      '{"table":{"family":"inet","name":"imp_egress"}}',
      '{"table":{"family":"ip","name":"nat"}}',
    ],
  },
  {
    part: 'a rule without its handle and what its counter counted',
    entries: [
      {
        rule: {
          family: 'ip',
          table: 't',
          handle: 4,
          expr: [{ counter: { packets: 5, bytes: 6 } }, { drop: null }],
        },
      },
    ],
    lines: ['{"rule":{"family":"ip","table":"t","expr":[{"counter":{}},{"drop":null}]}}'],
  },
  {
    part: 'a named counter and the rule that names it',
    entries: [
      { counter: { family: 'ip', table: 't', name: 'web', packets: 5, bytes: 6 } },
      { rule: { family: 'ip', table: 't', expr: [{ counter: 'web' }] } },
    ],
    lines: [
      '{"counter":{"family":"ip","table":"t","name":"web"}}',
      '{"rule":{"family":"ip","table":"t","expr":[{"counter":"web"}]}}',
    ],
  },
  {
    part: 'a quota with its limit',
    entries: [
      { rule: { family: 'ip', table: 't', expr: [{ quota: { val: 1, val_unit: 'mbytes' } }] } },
      { quota: { family: 'ip', table: 't', name: 'q', bytes: 1_048_576 } },
    ],
    lines: [
      '{"rule":{"family":"ip","table":"t","expr":[{"quota":{"val":1,"val_unit":"mbytes"}}]}}',
      '{"quota":{"family":"ip","table":"t","name":"q","bytes":1048576}}',
    ],
  },
  {
    part: 'the elements of a named set in order',
    entries: [{ set: { family: 'ip', table: 't', elem: ['imp1', 'imp0'] } }],
    lines: [String.raw`{"set":{"family":"ip","table":"t","elem":["\"imp0\"","\"imp1\""]}}`],
  },
  {
    part: 'the elements of a set inside a rule in order',
    entries: [
      { rule: { family: 'ip', table: 't', expr: [{ match: { right: { set: ['udp', 'tcp'] } } }] } },
    ],
    lines: [
      String.raw`{"rule":{"family":"ip","table":"t","expr":[{"match":{"right":{"set":["\"tcp\"","\"udp\""]}}}]}}`,
    ],
  },
  {
    part: 'two rules in the order the host has them',
    entries: [
      { rule: { family: 'ip', table: 't', expr: [{ drop: null }] } },
      { rule: { family: 'ip', table: 't', expr: [{ accept: null }] } },
    ],
    lines: [
      '{"rule":{"family":"ip","table":"t","expr":[{"drop":null}]}}',
      '{"rule":{"family":"ip","table":"t","expr":[{"accept":null}]}}',
    ],
  },
])('it prints $part', (row) => {
  const text = formatRuleset(JSON.stringify({ nftables: row.entries }));

  expect(text).toBe(row.lines.join('\n'));
});

test('it refuses an entry that names no table', () => {
  expect(() => formatRuleset('{"nftables":[{"rule":null}]}')).toThrow(
    'Cannot read the nftables entry {"rule":null}',
  );
});
