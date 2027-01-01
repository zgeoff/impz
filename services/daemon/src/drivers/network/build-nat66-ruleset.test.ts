import { expect, test } from 'bun:test';
import { buildNat66Removal, buildNat66Ruleset } from './build-nat66-ruleset';

test('#buildNat66Removal deletes the NAT66 table whether or not it exists', () => {
  expect(buildNat66Removal()).toBe('table ip6 imp_nat66 {}\ndelete table ip6 imp_nat66\n');
});

test('#buildNat66Ruleset masquerades the prefix out of the uplink in a table of its own', () => {
  expect(buildNat66Ruleset('fd12:3456:789a::/64', 'eth0')).toBe(
    [
      'table ip6 imp_nat66 {}',
      'delete table ip6 imp_nat66',
      'table ip6 imp_nat66 {',
      '  chain postrouting {',
      '    type nat hook postrouting priority srcnat; policy accept;',
      '    oifname "eth0" ip6 saddr fd12:3456:789a::/64 masquerade',
      '  }',
      '}',
      '',
    ].join('\n'),
  );
});
