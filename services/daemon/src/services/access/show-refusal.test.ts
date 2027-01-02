import { expect, test } from 'bun:test';
import { buildAddressTakenRefusal } from '../../core/errors/build-address-taken-refusal';
import { buildRefused } from '../../core/tables/refused';
import { buildMockImpAttributes } from '../../test-utils/services/build-mock-imp-attributes';
import { buildMockPrincipal } from '../../test-utils/services/build-mock-principal';
import { showRefusal } from './show-refusal';

test('it names the imp that has the address to a caller who may read it', () => {
  const caller = buildMockPrincipal({ grants: [{ scope: 'read', on: { names: ['dev-*'] } }] });

  const refused = buildAddressTakenRefusal(
    { kind: 'imp', name: 'shop/web', message: 'the address of shop/web is taken' },
    {
      fullMessage: 'the address of shop/web is that of dev-a',
      holder: buildMockImpAttributes({ name: 'dev-a' }),
    },
  );

  const shown = showRefusal(refused, { principal: caller, nowMs: 1_000_000 });

  expect(shown).toStrictEqual(
    buildRefused('CONFLICT', 'the address of shop/web is that of dev-a', {
      kind: 'imp',
      name: 'shop/web',
    }),
  );
});

test.each([
  { title: 'that the caller may not read', holder: buildMockImpAttributes({ name: 'prod' }) },
  { title: 'that no caller may hear of', holder: null },
])('it leaves out an imp $title', (row) => {
  const caller = buildMockPrincipal({ grants: [{ scope: 'read', on: { names: ['dev-*'] } }] });

  const refused = buildAddressTakenRefusal(
    { kind: 'imp', name: 'shop/web', message: 'the address of shop/web is taken' },
    { fullMessage: 'the address of shop/web is that of another imp', holder: row.holder },
  );

  const shown = showRefusal(refused, { principal: caller, nowMs: 1_000_000 });

  expect(shown).toStrictEqual(
    buildRefused('CONFLICT', 'the address of shop/web is taken', {
      kind: 'imp',
      name: 'shop/web',
    }),
  );
});

test('it passes a refusal with nothing to hide as it is', () => {
  const refused = buildRefused('BUSY', 'The imp is in use.');
  const shown = showRefusal(refused, { principal: buildMockPrincipal(), nowMs: 1_000_000 });

  expect(shown).toBe(refused);
});
