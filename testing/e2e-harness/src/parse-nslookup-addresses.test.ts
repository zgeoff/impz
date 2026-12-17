import { expect, test } from 'bun:test';
import { parseNslookupAddresses } from './parse-nslookup-addresses';

test('it lists the addresses of the name, without the server it asked', () => {
  const output = [
    'Server:\t\t8.8.8.8',
    'Address:\t8.8.8.8:53',
    '',
    'Non-authoritative answer:',
    'Name:\t10-250-77-1.sslip.io',
    'Address: 10.250.77.1',
    '',
  ].join('\n');

  expect(parseNslookupAddresses(output)).toStrictEqual(['10.250.77.1']);
});

test('it lists no address for a name the server answered with none', () => {
  const output = [
    'Server:\t\t8.8.8.8',
    'Address:\t8.8.8.8:53',
    '',
    "*** Can't find 10-250-77-1.sslip.io: No answer",
    '',
  ].join('\n');

  expect(parseNslookupAddresses(output)).toStrictEqual([]);
});

test('it returns null when no server answered', () => {
  expect(
    parseNslookupAddresses(';; connection timed out; no servers could be reached\n'),
  ).toBeNull();
});
