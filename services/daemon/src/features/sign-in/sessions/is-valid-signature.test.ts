import { expect, test } from 'bun:test';
import { isValidSignature } from './is-valid-signature';

interface RefusedSignatureRow {
  readonly kind: string;
  readonly key: string;
  readonly text: string;
  readonly signature: string;
}

test('it accepts the signature of the text under the key', () => {
  // test case 2 of RFC 4231
  const isValid = isValidSignature(
    Buffer.from('Jefe'),
    'what do ya want for nothing?',
    'W9zBRr9gdU5qBCQmCJV1x1oAPwidJzmDnexYuWTsOEM',
  );

  expect(isValid).toStrictEqual(true);
});

test.each<RefusedSignatureRow>([
  {
    kind: 'the signature under another key',
    key: 'Jeff',
    text: 'what do ya want for nothing?',
    signature: 'W9zBRr9gdU5qBCQmCJV1x1oAPwidJzmDnexYuWTsOEM',
  },
  {
    kind: 'the signature of other text',
    key: 'Jefe',
    text: 'what do ya want for nothing?!',
    signature: 'W9zBRr9gdU5qBCQmCJV1x1oAPwidJzmDnexYuWTsOEM',
  },
  {
    kind: 'the signature in another case',
    key: 'Jefe',
    text: 'what do ya want for nothing?',
    signature: 'W9ZBRR9GDU5QBCQMCJV1X1OAPWIDJZMDNEXYUWTSOEM',
  },
  {
    kind: 'the signature with characters after it',
    key: 'Jefe',
    text: 'what do ya want for nothing?',
    signature: 'W9zBRr9gdU5qBCQmCJV1x1oAPwidJzmDnexYuWTsOEM==',
  },
  {
    kind: 'the signature as hex',
    key: 'Jefe',
    text: 'what do ya want for nothing?',
    signature: '5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843',
  },
  {
    kind: 'a cut signature',
    key: 'Jefe',
    text: 'what do ya want for nothing?',
    signature: 'W9zBRr9gdU5qBCQmCJV1',
  },
  {
    kind: 'an empty signature',
    key: 'Jefe',
    text: 'what do ya want for nothing?',
    signature: '',
  },
])('it refuses $kind', (row) => {
  expect(isValidSignature(Buffer.from(row.key), row.text, row.signature)).toStrictEqual(false);
});
