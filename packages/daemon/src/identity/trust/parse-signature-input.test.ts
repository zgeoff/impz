import { expect, test } from 'bun:test';
import { parseSignatureInput } from './parse-signature-input';

test('#parseSignatureInput reads components, the req flag and parameters', () => {
  const text = '("@method" "signature";req);created=1618884473;nonce="a b";keyid="host:1"';

  expect(parseSignatureInput(`imp=${text}`, 'imp')).toStrictEqual({
    components: [
      { name: '@method', isReq: false },
      { name: 'signature', isReq: true },
    ],
    params: [
      ['created', 1_618_884_473],
      ['nonce', 'a b'],
      ['keyid', 'host:1'],
    ],
    text,
  });
});

test('#parseSignatureInput reads a string with an escaped quote', () => {
  expect(parseSignatureInput(String.raw`imp=();nonce="a\"b"`, 'imp')?.params).toStrictEqual([
    ['nonce', 'a"b'],
  ]);
});

test.each([
  { row: 'another label', header: 'other=("a");created=1' },
  { row: 'two members', header: 'imp=("a");created=1, imp2=("b");created=2' },
  { row: 'a parameter on a component other than req', header: 'imp=("a";sf);created=1' },
  { row: 'a component with no quotes', header: 'imp=(a);created=1' },
  { row: 'text after the member', header: 'imp=("a");created=1 junk' },
  { row: 'an unterminated list', header: 'imp=("a";created=1' },
  { row: 'a parameter with no value', header: 'imp=("a");created' },
  { row: 'a decimal parameter', header: 'imp=("a");created=1.5' },
  { row: 'no list', header: 'imp=created' },
])('#parseSignatureInput reads $row as no field', (row) => {
  expect(parseSignatureInput(row.header, 'imp')).toBeNull();
});
