import { expect, test } from 'bun:test';
import {
  IMP_ERRORS,
  IMP_ERROR_STATUS_MAP,
  ImpSchema,
  impContract,
  procedureOwners,
  publicParts,
} from '@impz/api';
import { bindProcedure } from '@impz/api/legacy';
import { procedure } from '@impz/api/public';
import * as z from 'zod';
import { checkPublicContract } from './check-public-contract';

function setupTest() {
  return {
    api: { impContract, publicParts, procedureOwners, IMP_ERRORS, IMP_ERROR_STATUS_MAP, ImpSchema },
  };
}

test('it pairs every declared path with its own executable schemas', () => {
  const ctx = setupTest();

  expect(() => {
    checkPublicContract(ctx.api);
  }).not.toThrow();
});

test('it rejects a path assigned to a different owner', () => {
  const ctx = setupTest();

  expect(() => {
    checkPublicContract({
      ...ctx.api,
      procedureOwners: { ...ctx.api.procedureOwners, 'imps.get': 'seasons' },
    });
  }).toThrow('Wrong owner');
});

test('it rejects an undeclared error even when it comes with a status', () => {
  const ctx = setupTest();
  const errors = { ...ctx.api.IMP_ERRORS, UNDECLARED: { message: 'unclaimed' } };
  const statuses = { ...ctx.api.IMP_ERROR_STATUS_MAP, UNDECLARED: 500 };

  expect(() => {
    checkPublicContract({ ...ctx.api, IMP_ERRORS: errors, IMP_ERROR_STATUS_MAP: statuses });
  }).toThrow('Error inventory differs');
});

test.each([
  'UNAUTHORIZED',
  'BUSY',
  'HOST_NEEDS_REBOOT',
  'VM_ALIVE',
  'START_FAILED',
  'HOOK_SILENT',
  'IN_USE',
])('it rejects a part claiming ownership of %s', (code) => {
  const ctx = setupTest();
  const error = { message: code, status: 409 };

  expect(() => {
    checkPublicContract({
      ...ctx.api,
      publicParts: { ...ctx.api.publicParts, warehouse: { errors: { [code]: error } } },
      IMP_ERRORS: { ...ctx.api.IMP_ERRORS, [code]: error },
      IMP_ERROR_STATUS_MAP: { ...ctx.api.IMP_ERROR_STATUS_MAP, [code]: error.status },
    });
  }).toThrow(`Changed error ${code}`);
});

test('it rejects a status with no corresponding error', () => {
  const ctx = setupTest();
  const statuses = { ...ctx.api.IMP_ERROR_STATUS_MAP, UNDECLARED: 500 };

  expect(() => {
    checkPublicContract({ ...ctx.api, IMP_ERROR_STATUS_MAP: statuses });
  }).toThrow('Status inventory differs');
});

test('it rejects a missing stop refusal contributed by another owner', () => {
  const ctx = setupTest();

  const declaration = procedure({
    access: { on: 'none' },
    refusals: [],
    may: ['stop'],
    answersWithin: { seconds: 20 },
    whenCallerLeaves: 'ends',
    canRepeat: true,
    onClaimedImp: 'answers',
  })
    .input(z.strictObject({}))
    .output(z.string());

  const code = { message: 'check the records', status: 409 };

  const generated = {
    ...ctx.api,
    publicParts: {
      warehouse: { procedures: { stock: { read: declaration } } },
      events: { errors: { WAREHOUSE_BUSY: code }, hookCodes: { stop: ['WAREHOUSE_BUSY'] } },
    },
    impContract: {
      ...impContract,
      stock: {
        read: bindProcedure(declaration, declaration.output, {
          VM_ALIVE: {},
          DISK_FULL: IMP_ERRORS.DISK_FULL,
          IN_USE: {},
          HOOK_SILENT: {},
        }),
      },
    },
  };

  expect(() => {
    checkPublicContract(generated);
  }).toThrow('Wrong refusals on stock.read');
});

test('it rejects an extra refusal on an open call', () => {
  const ctx = setupTest();

  const declaration = procedure({
    access: { on: 'none' },
    refusals: [],
    answersWithin: { seconds: 20 },
    whenCallerLeaves: 'ends',
    canRepeat: true,
    onClaimedImp: 'answers',
  })
    .input(z.strictObject({}))
    .output(z.string());

  const generated = {
    ...ctx.api,
    publicParts: { warehouse: { procedures: { stock: { read: declaration } } } },
    impContract: {
      ...impContract,
      stock: {
        read: bindProcedure(declaration, declaration.output, { DISK_FULL: IMP_ERRORS.DISK_FULL }),
      },
    },
  };

  expect(() => {
    checkPublicContract(generated);
  }).toThrow('Wrong refusals on stock.read');
});
