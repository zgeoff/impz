import { expect, test } from 'bun:test';
import { parseClaimColumns } from './parse-claim-columns';

function setupTest() {
  return {
    claimed: {
      id: 'imp-1',
      claim_feature: 'moves',
      claim_key: 'leaving/t1',
      claim_owner_may: 'keep',
      claim_hidden: 0,
      claim_refusal: '{"kind":"refused","code":"MOVING","message":"the imp is moving"}',
    },
  };
}

test('it reads a row with no claim columns set as free', () => {
  expect(
    parseClaimColumns({
      id: 'imp-1',
      claim_feature: null,
      claim_key: null,
      claim_owner_may: null,
      claim_hidden: null,
      claim_refusal: null,
    }),
  ).toBeNull();
});

test('it reads every part of a complete claim', () => {
  expect(
    parseClaimColumns({
      id: 'imp-1',
      claim_feature: 'images',
      claim_key: 'build/b1',
      claim_owner_may: 'run',
      claim_hidden: 1,
      claim_refusal:
        '{"kind":"refused","code":"BUILDER","message":"it builds an image","data":{"retryAfterS":30}}',
    }),
  ).toStrictEqual({
    feature: 'images',
    key: 'build/b1',
    ownerMay: 'run',
    isHidden: true,
    refusal: {
      kind: 'refused',
      code: 'BUILDER',
      message: 'it builds an image',
      data: { retryAfterS: 30 },
    },
  });
});

test('it reads a refusal without data, and a claim that hides nothing', () => {
  const ctx = setupTest();

  expect(parseClaimColumns(ctx.claimed)).toStrictEqual({
    feature: 'moves',
    key: 'leaving/t1',
    ownerMay: 'keep',
    isHidden: false,
    refusal: { kind: 'refused', code: 'MOVING', message: 'the imp is moving' },
  });
});

test.each([
  { claim_feature: null },
  { claim_key: null },
  { claim_owner_may: null },
  { claim_hidden: null },
  { claim_refusal: null },
])('it refuses a claim whose only missing part is %j', (missing) => {
  const ctx = setupTest();

  expect(() => parseClaimColumns({ ...ctx.claimed, ...missing })).toThrowWithMessage(
    Error,
    'imp imp-1 has a stored claim that impd cannot read',
  );
});

test.each([
  { claim_feature: 'moves' },
  { claim_key: 'leaving/t1' },
  { claim_owner_may: 'keep' },
  { claim_hidden: 0 },
  { claim_refusal: '{"kind":"refused","code":"MOVING","message":"the imp is moving"}' },
])('it refuses a row that holds only %j', (part) => {
  expect(() =>
    parseClaimColumns({
      id: 'imp-1',
      claim_feature: null,
      claim_key: null,
      claim_owner_may: null,
      claim_hidden: null,
      claim_refusal: null,
      ...part,
    }),
  ).toThrowWithMessage(Error, 'imp imp-1 has a stored claim that impd cannot read');
});

test.each([
  { claim_feature: '' },
  { claim_key: '  ' },
  { claim_owner_may: 'stop' },
  { claim_hidden: 2 },
  { claim_refusal: '' },
  { claim_refusal: 'MOVING' },
  { claim_refusal: 'null' },
  { claim_refusal: '[]' },
  { claim_refusal: '{"kind":"allowed","code":"MOVING","message":"moving"}' },
  { claim_refusal: '{"kind":"refused","message":"moving"}' },
  { claim_refusal: '{"kind":"refused","code":7,"message":"moving"}' },
  { claim_refusal: '{"kind":"refused","code":"MOVING"}' },
  { claim_refusal: '{"kind":"refused","code":"MOVING","message":null}' },
  { claim_refusal: '{"kind":"refused","code":"MOVING","message":"moving","token":"t"}' },
])('it refuses a claim with the corrupt part %j', (corrupt) => {
  const ctx = setupTest();

  expect(() => parseClaimColumns({ ...ctx.claimed, ...corrupt })).toThrowWithMessage(
    Error,
    'imp imp-1 has a stored claim that impd cannot read',
  );
});
