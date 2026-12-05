import {
  ImageRefSchema,
  callerContract,
  collectProcedureAccess,
  hasScope,
  isImpAllowed,
} from '@impz/api';
import type { CallerAccess, ImpAttributes } from '@impz/api';
import { findDeclaredAccess, findField } from '../../identity/auth/access-policy';
import { isImpdError } from '../../platform/errors/impd-error';
import type { Caller } from '../../platform/principal/caller';
import { toPrincipal } from '../../platform/principal/to-principal';
import { requireCallAccess } from '../../surface/require-call-access';
import { buildMockImpRecord } from '../imps/build-mock-imp-record';
import { buildMockCaller } from './build-mock-caller';
import { buildMockImpAttributes } from './build-mock-imp-attributes';

export interface Outcome {
  readonly allowed: boolean;
  readonly reason: string | null;

  // the call fails as an imp that does not exist
  readonly notFound: boolean;
}

export interface ParityMismatch {
  readonly procedure: string;
  readonly call: string;
  readonly expected: Outcome;
  readonly actual: Outcome;
}

// Runs every procedure with an access rule through the middleware's check, on calls inside and
// outside the name pattern `dev-*`, and returns each call whose outcome differs from the pattern
// check's. An imp outside the patterns now fails as not found, and that is no difference.
export async function readAccessParity(overrides: Partial<Caller>): Promise<ParityMismatch[]> {
  const caller = buildMockCaller(overrides);
  const mismatches: ParityMismatch[] = [];

  for (const entry of collectProcedureAccess(callerContract)) {
    const access = entry.access === null ? null : findDeclaredAccess({ access: entry.access });

    if (access === null) {
      continue;
    }

    for (const call of buildCalls(entry.path, access)) {
      const expected = readExpected(access, caller, call);

      const actual = await readActual(entry.path, access, caller, call);

      if (
        expected.allowed !== actual.allowed ||
        expected.reason !== actual.reason ||
        expected.notFound !== actual.notFound
      ) {
        mismatches.push({ procedure: entry.path, call: call.title, expected, actual });
      }
    }
  }

  return mismatches;
}

// one call to a procedure: its input, the imps that exist and are named by it, and what the host
// holds that the check reads
interface ParityCall {
  readonly title: string;
  readonly input: unknown;
  readonly named: readonly ImpAttributes[];
  readonly secretGeneration: string | null;
  readonly heldRef: string | null;
}

const INSIDE = buildMockImpAttributes({ name: 'dev-a' });
const OUTSIDE = buildMockImpAttributes({ name: 'prod-a' });

function buildCalls(procedure: string, access: Readonly<CallerAccess>): ParityCall[] {
  if (access.on === 'any' || access.on === 'host') {
    return [buildCall(access.on, {}, [])];
  }

  if (access.on === 'image') {
    return access.held === true ? buildPinCalls() : buildAddCalls();
  }

  if (access.on === 'grant') {
    return buildGrantCalls();
  }

  if (procedure === 'imps.create') {
    return [
      ...[INSIDE, OUTSIDE].map((imp) => buildCall(`names ${imp.name}`, { name: imp.name }, [])),
      buildCall('names no imp', {}, []),
    ];
  }

  if (access.fields.includes('source')) {
    return [INSIDE, OUTSIDE].flatMap((source) =>
      [INSIDE, OUTSIDE].map((created) =>
        buildCall(
          `from ${source.name} to ${created.name}`,
          { source: source.name, name: created.name },
          [source],
        ),
      ),
    );
  }

  return [
    ...[INSIDE, OUTSIDE].map((imp) => buildCall(imp.name, { name: imp.name }, [imp])),
    buildCall('names no imp', {}, []),
  ];
}

function buildCall(
  title: string,
  input: unknown,
  named: readonly ImpAttributes[],
  overrides: Partial<Pick<ParityCall, 'secretGeneration' | 'heldRef'>> = {},
): ParityCall {
  return { title, input, named, secretGeneration: null, heldRef: null, ...overrides };
}

export const PARITY_PREFIX = 'ghcr.io/org/';
const REF = `${PARITY_PREFIX}app@sha256:${'a'.repeat(64)}`;
const OUTSIDE_REF = `docker.io/x/app@sha256:${'a'.repeat(64)}`;

function buildPinCalls(): ParityCall[] {
  return ['dev-img', 'prod-img'].flatMap((name) => [
    buildCall('no name', {}, [], { heldRef: null }),
    buildCall(`${name} not held`, { name }, [], { heldRef: null }),
    buildCall(`${name} held in the prefix`, { name }, [], { heldRef: REF }),
    buildCall(`${name} held outside the prefix`, { name }, [], { heldRef: OUTSIDE_REF }),
  ]);
}

function buildAddCalls(): ParityCall[] {
  return ['dev-img', 'prod-img'].flatMap((name) => [
    buildCall('by ref with no name', { ref: REF }, []),
    buildCall(`${name} by ref`, { name, ref: REF }, []),
    buildCall(`${name} by ref outside the prefix`, { name, ref: OUTSIDE_REF }, []),
    buildCall(`${name} by tag`, { name, ref: `${PARITY_PREFIX}app:latest` }, []),
    buildCall(`${name} with no ref`, { name }, []),
    buildCall(`${name} from ${INSIDE.name}`, { name, imp: INSIDE.name }, [INSIDE]),
    buildCall(`${name} from ${OUTSIDE.name}`, { name, imp: OUTSIDE.name }, [OUTSIDE]),
    buildCall(`${name} by ref and from ${INSIDE.name}`, { name, ref: REF, imp: INSIDE.name }, [
      INSIDE,
    ]),
  ]);
}

export const PARITY_SECRET = { name: 'token', generation: 'g2' };

function buildGrantCalls(): ParityCall[] {
  return [INSIDE, OUTSIDE].flatMap((imp) =>
    [
      PARITY_SECRET,
      { name: PARITY_SECRET.name, generation: null },
      { name: 'other', generation: 'g9' },
    ].map((secret) =>
      buildCall(
        `${secret.name} at ${secret.generation ?? 'no generation'} on ${imp.name}`,
        { name: imp.name, secret: secret.name },
        [imp],
        { secretGeneration: secret.generation },
      ),
    ),
  );
}

// What a caller with patterns got before grants, from the call's facts.
function readExpected(
  access: Readonly<CallerAccess>,
  caller: Caller,
  call: Readonly<ParityCall>,
): Outcome {
  const refusal = readLegacyRefusal(access, caller, call);

  if (call.named.some((imp) => !isImpAllowed(caller.imps, imp.name))) {
    return { allowed: false, reason: null, notFound: true };
  }

  return refusal === null
    ? { allowed: true, reason: null, notFound: false }
    : { allowed: false, reason: refusal.reason, notFound: false };
}

interface LegacyRefusal {
  readonly reason: string | null;
}

function readLegacyRefusal(
  access: Readonly<CallerAccess>,
  caller: Caller,
  call: Readonly<ParityCall>,
): LegacyRefusal | null {
  if (!hasScope(caller.scope, access.scope)) {
    return { reason: 'scope' };
  }

  if (access.on === 'grant' && (caller.kind === 'oauth' || caller.kind === 'service')) {
    return { reason: null };
  }

  if (access.on === 'imp' && access.noGrantable === true && caller.grantable.length > 0) {
    return { reason: null };
  }

  const patterns = caller.imps;

  if (access.on === 'any' || patterns === null) {
    return null;
  }

  if (access.on === 'host') {
    return { reason: null };
  }

  if (access.on === 'image') {
    return readLegacyImageRefusal(access.held === true, caller, patterns, call);
  }

  const names = access.fields.map((field) => findField(call.input, field));
  const outside = names.some((name) => name === null || !isImpAllowed(patterns, name));

  if (outside) {
    return { reason: 'imp_out_of_scope' };
  }

  if (access.on === 'imp') {
    return null;
  }

  const entry = caller.grantable.find(
    (each) => each.name === findField(call.input, access.secretField),
  );

  return entry !== undefined && call.secretGeneration === entry.generation
    ? null
    : { reason: 'not_grantable' };
}

function readLegacyImageRefusal(
  held: boolean,
  caller: Caller,
  patterns: readonly string[],
  call: Readonly<ParityCall>,
): LegacyRefusal | null {
  const prefix = caller.imageRefPrefix;
  const name = findField(call.input, 'name');

  if (prefix === null) {
    return { reason: null };
  }

  if (!held) {
    const ref = findField(call.input, 'ref');

    if (ref === null || findField(call.input, 'imp') !== null) {
      return { reason: null };
    }

    if (!ImageRefSchema.safeParse(ref).success) {
      return { reason: null };
    }
  }

  if (name === null || !isImpAllowed(patterns, name)) {
    return { reason: 'imp_out_of_scope' };
  }

  const ref = held ? call.heldRef : findField(call.input, 'ref');

  if (ref !== null && !ref.startsWith(prefix)) {
    return { reason: null };
  }

  if (!held && !/@sha256:[0-9a-f]{64}$/u.test(ref ?? '')) {
    return { reason: null };
  }

  return null;
}

async function readActual(
  procedure: string,
  access: Readonly<CallerAccess>,
  caller: Caller,
  call: Readonly<ParityCall>,
): Promise<Outcome> {
  const held = call.heldRef === null ? undefined : { ref: call.heldRef };

  try {
    await requireCallAccess(
      { procedure, access, principal: toPrincipal(caller, 'test'), input: call.input },
      {
        readImp: (name) => {
          const imp = call.named.find((each) => each.name === name);
          const record = imp === undefined ? undefined : buildMockImpRecord(imp);

          return Promise.resolve(record);
        },
        readSecretGeneration: () => Promise.resolve(call.secretGeneration),
        readImage: () => Promise.resolve(held),
        now: () => 0,
      },
    );
  } catch (error) {
    if (isImpdError(error, 'NOT_FOUND')) {
      return { allowed: false, reason: null, notFound: true };
    }

    if (isImpdError(error, 'FORBIDDEN')) {
      return { allowed: false, reason: readReason(error.data), notFound: false };
    }

    throw error;
  }

  return { allowed: true, reason: null, notFound: false };
}

function readReason(data: unknown): string | null {
  if (typeof data !== 'object' || data === null) {
    return null;
  }

  const reason: unknown = Reflect.get(data, 'reason');

  return typeof reason === 'string' ? reason : null;
}
