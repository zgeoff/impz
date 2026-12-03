import { expect, test } from 'bun:test';
import { parseResourceType } from './parse-resource-type';

test('it reads the type of a URN', () => {
  expect(parseResourceType('urn:pulumi:dev::project::impz:index:Token::dispatcher')).toBe(
    'impz:index:Token',
  );
});

test('it reads the type of a child as the last type of its parent chain', () => {
  expect(
    parseResourceType('urn:pulumi:dev::project::my:mod:Group$impz:index:Secret::relay-key'),
  ).toBe('impz:index:Secret');
});
