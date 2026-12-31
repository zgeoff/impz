import { isDeepStrictEqual } from 'node:util';
import {
  CAPTURE_ERRORS,
  COMMON_ERRORS,
  LEGACY_ERRORS,
  LegacyImpSchema,
  POLICY_ERRORS,
  RESTORE_ERRORS,
  collectProcedureAccess,
  legacyCallerContract,
  legacyInventory,
  sessionContract,
} from '@impz/api/legacy';
import type {
  ProcedureRules,
  PublicPart,
  PublicProcedure,
  PublicProcedures,
} from '@impz/api/public';
import { isRecord } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import * as z from 'zod';
import { PublicPartSchema } from '../../generate/public-part-schema';
import {
  PUBLISHED_SHARED_ERROR_STATUSES,
  SHARED_ERROR_STATUSES,
} from '../../generate/resolve-public-api';

const entries = z.record(z.string(), z.unknown());
const errorEntries = z.record(z.string(), entries);

const LegacyErrorsSchema = z.object({
  CAPTURE_ERRORS: errorEntries,
  COMMON_ERRORS: errorEntries,
  LEGACY_ERRORS: errorEntries,
  POLICY_ERRORS: errorEntries,
  RESTORE_ERRORS: errorEntries,
});

const ProjectionSchema = z.object({
  impContract: entries,
  publicParts: z.record(z.string(), PublicPartSchema),
  procedureOwners: z.record(z.string(), z.string()),
  ImpSchema: z.instanceof(z.ZodObject),
  IMP_ERRORS: errorEntries,
  IMP_ERROR_STATUS_MAP: z.record(z.string(), z.number()),
});

const DEFAULT_LEGACY_ERRORS = {
  CAPTURE_ERRORS,
  COMMON_ERRORS,
  LEGACY_ERRORS,
  POLICY_ERRORS,
  RESTORE_ERRORS,
};

export function checkPublicContract(
  projection: unknown,
  legacyDeclarations: unknown = DEFAULT_LEGACY_ERRORS,
) {
  const api = ProjectionSchema.parse(projection);
  const legacy = LegacyErrorsSchema.parse(legacyDeclarations);

  const owners = new Map<string, string>();
  const fields = new Set(Object.keys(LegacyImpSchema.shape));
  const codes = new Set<string>();
  const statuses = new Map<string, number>();
  const sharedStatuses = new Map(PUBLISHED_SHARED_ERROR_STATUSES);

  for (const [code, error] of Object.entries({
    ...legacy.LEGACY_ERRORS,
    ...legacy.COMMON_ERRORS,
    ...legacy.RESTORE_ERRORS,
    ...legacy.POLICY_ERRORS,
    ...legacy.CAPTURE_ERRORS,
  })) {
    invariant(!SHARED_ERROR_STATUSES.has(code), `Duplicate error: ${code}`);

    const published = api.IMP_ERRORS[code];

    invariant(
      published !== undefined &&
        published['data'] === error['data'] &&
        published['message'] === error['message'],
      `Changed error ${code}`,
    );

    codes.add(code);

    if (!legacyInventory.reserved.includes(code)) {
      const status = api.IMP_ERROR_STATUS_MAP[code];

      invariant(status !== undefined, `Missing legacy status ${code}`);

      statuses.set(code, status);
    }
  }

  const parts = Object.values(api.publicParts);

  const check = (owner: string, procedures: PublicProcedures, path: string[]): void => {
    for (const [name, entry] of Object.entries(procedures)) {
      const segments = [...path, name];

      if (!isProcedure(entry)) {
        check(owner, entry, segments);
        continue;
      }

      const key = segments.join('.');

      invariant(!owners.has(key), `Duplicate owner of ${key}`);

      owners.set(key, owner);

      const node = segments.reduce<unknown>((value, segment) => {
        invariant(isRecord(value) && Object.hasOwn(value, segment), `Missing procedure ${key}`);

        return value[segment];
      }, api.impContract);

      invariant(isRecord(node) && isRecord(node['~orpc']), `Missing binding ${key}`);

      const binding = node['~orpc'];
      const output = entry.output === 'imp' ? api.ImpSchema : entry.output;

      invariant(
        Array.isArray(binding['inputSchemas']) &&
          binding['inputSchemas'].length === 1 &&
          binding['inputSchemas'][0] === entry.input,
        `Changed input on ${key}`,
      );

      invariant(
        Array.isArray(binding['outputSchemas']) &&
          binding['outputSchemas'].length === 1 &&
          binding['outputSchemas'][0] === output,
        `Changed output on ${key}`,
      );

      invariant(isDeepStrictEqual(binding['meta'], entry.rules), `Changed rules on ${key}`);
      invariant(isRecord(binding['errorMap']), `Missing errors on ${key}`);

      const required = collectExpectedCodes(entry.rules, parts);

      const boundCodes = new Set(Object.keys(binding['errorMap']));

      invariant(isDeepStrictEqual(boundCodes, required), `Wrong refusals on ${key}`);

      for (const code of required) {
        const status = SHARED_ERROR_STATUSES.get(code);

        if (status !== undefined) {
          sharedStatuses.set(code, status);
        }

        const error = binding['errorMap'][code];

        invariant(
          isRecord(error) &&
            Object.hasOwn(api.IMP_ERRORS, code) &&
            error['data'] === api.IMP_ERRORS[code]?.['data'],
          `Missing refusal ${key} ${code}`,
        );
      }
    }
  };

  for (const [owner, part] of Object.entries(api.publicParts)) {
    check(owner, part.procedures ?? {}, []);

    for (const [key, schema] of Object.entries(part.impFields ?? {})) {
      invariant(!fields.has(key) && api.ImpSchema.shape[key] === schema, `Changed field ${key}`);

      fields.add(key);
    }

    for (const [code, error] of Object.entries(part.errors ?? {})) {
      invariant(
        !codes.has(code) &&
          !SHARED_ERROR_STATUSES.has(code) &&
          api.IMP_ERRORS[code]?.['data'] === error.data &&
          api.IMP_ERRORS[code]?.['message'] === error.message &&
          api.IMP_ERROR_STATUS_MAP[code] === error.status,
        `Changed error ${code}`,
      );

      codes.add(code);
      statuses.set(code, error.status);
    }
  }

  for (const [code, status] of sharedStatuses) {
    invariant(isDeepStrictEqual(api.IMP_ERRORS[code], { message: code }), `Changed error ${code}`);

    codes.add(code);

    if (status !== null) {
      statuses.set(code, status);
    }
  }

  const expected = new Set(
    [
      ...collectProcedureAccess(legacyCallerContract),
      ...collectProcedureAccess(sessionContract),
    ].map((entry) => entry.path),
  );

  for (const key of owners.keys()) {
    invariant(!expected.has(key), `Overlap with legacy path ${key}`);

    expected.add(key);
  }

  const actual = new Set(collectProcedureAccess(api.impContract).map((entry) => entry.path));

  invariant(isDeepStrictEqual(expected, actual), 'Procedure inventory differs');
  invariant(isDeepStrictEqual(Object.fromEntries(owners), api.procedureOwners), 'Wrong owner');

  const keys = new Set(Object.keys(api.IMP_ERRORS));

  invariant(isDeepStrictEqual(codes, keys), 'Error inventory differs');

  const expectedStatuses = Object.fromEntries(statuses);

  invariant(
    isDeepStrictEqual(expectedStatuses, api.IMP_ERROR_STATUS_MAP),
    'Status inventory differs',
  );

  const actualFields = new Set(Object.keys(api.ImpSchema.shape));

  invariant(isDeepStrictEqual(fields, actualFields), 'Imp fields differ');

  return api;
}

function isProcedure(node: PublicProcedures | PublicProcedure): node is PublicProcedure {
  return 'input' in node && node.input instanceof z.ZodType;
}

function collectExpectedCodes(
  rules: ProcedureRules,
  parts: readonly PublicPart[],
): ReadonlySet<string> {
  const codes = [...rules.refusals];

  if (rules.access.on !== 'none') {
    codes.push('UNAUTHORIZED', 'FORBIDDEN');
  }

  if (rules.access.on === 'imp' || rules.access.on === 'grant') {
    codes.push('NOT_FOUND', 'BUSY', 'PARKED', 'SERVICE_UNAVAILABLE', 'MOVING');

    for (const part of parts) {
      codes.push(...(part.claimCodes ?? []));
    }
  }

  if (rules.may?.includes('stop') === true) {
    codes.push('VM_ALIVE', 'DISK_FULL', 'IN_USE', 'HOOK_SILENT');

    for (const part of parts) {
      codes.push(...(part.hookCodes?.stop ?? []));
    }
  }

  if (rules.may?.includes('start') === true) {
    codes.push(
      'RAM_BUDGET_EXCEEDED',
      'DISK_FULL',
      'HOST_NEEDS_REBOOT',
      'VM_ALIVE',
      'START_FAILED',
      'HOOK_SILENT',
    );

    for (const part of parts) {
      codes.push(...(part.hookCodes?.start ?? []));
    }
  }

  return new Set(codes);
}
