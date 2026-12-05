import { callerContract, collectProcedureAccess } from '@impz/api';
import type { CallerAccess, ImpAttributes } from '@impz/api';
import { checkAccess, findDeclaredAccess } from '../../identity/auth/access-policy';
import type { AccessReaders } from '../../identity/auth/access-policy';
import type { Caller } from '../../platform/principal/caller';
import { decide } from '../../platform/principal/decide';
import { toLegacyGrants } from '../../platform/principal/to-legacy-grants';
import type { Target } from '../../platform/principal/types';
import { buildMockCaller } from './build-mock-caller';
import { buildMockImpAttributes } from './build-mock-imp-attributes';
import { buildMockPrincipal } from './build-mock-principal';

export interface Outcome {
  readonly allowed: boolean;
  readonly reason: string | null;
}

export interface ParityMismatch {
  readonly procedure: string;
  readonly call: string;
  readonly today: Outcome;
  readonly decided: Outcome;
}

// Runs every procedure with an access rule for the caller, through checkAccess and through
// decide() over the caller's legacy grants, on calls inside and outside the name pattern `dev-*`,
// such as a fork between the two. Returns each call where they differ in allowed or in reason.
export async function readAccessParity(overrides: Partial<Caller>): Promise<ParityMismatch[]> {
  const caller = buildMockCaller(overrides);
  const mismatches: ParityMismatch[] = [];

  for (const entry of collectProcedureAccess(callerContract)) {
    const access = entry.access === null ? null : findDeclaredAccess({ access: entry.access });

    if (access === null) {
      continue;
    }

    for (const call of buildCalls(entry.path, access)) {
      const today = await readToday(access, caller, call);

      const decided = readDecided(access, caller, call);

      if (today.allowed !== decided.allowed || today.reason !== decided.reason) {
        mismatches.push({ procedure: entry.path, call: call.title, today, decided });
      }
    }
  }

  return mismatches;
}

// one call to a procedure: the input checkAccess reads, what it reads from the host, and the
// targets that decide() takes for the same call
interface ParityCall {
  readonly title: string;
  readonly input: unknown;
  readonly readers: AccessReaders;
  readonly targets: readonly Target[];
}

const INSIDE = buildMockImpAttributes({ name: 'dev-a' });
const OUTSIDE = buildMockImpAttributes({ name: 'prod-a' });

function buildCalls(procedure: string, access: Readonly<CallerAccess>): ParityCall[] {
  if (access.on === 'any' || access.on === 'host') {
    return [{ title: access.on, input: {}, readers: buildReaders(), targets: [{ on: access.on }] }];
  }

  if (access.on === 'image') {
    return access.held === true ? buildPinCalls() : buildAddCalls();
  }

  if (access.on === 'grant') {
    return buildGrantCalls();
  }

  if (procedure === 'imps.create') {
    return buildCreateCalls();
  }

  if (access.fields.includes('source')) {
    return buildForkCalls();
  }

  const forksOrMoves = access.noGrantable === true;

  return [INSIDE, OUTSIDE].map((imp) => ({
    title: imp.name,
    input: { name: imp.name },
    readers: buildReaders(),
    targets: [buildImpsTarget(imp, forksOrMoves)],
  }));
}

export const PARITY_SECRET = { name: 'token', generation: 'g2' };

function buildReaders(overrides: Partial<AccessReaders> = {}): AccessReaders {
  return {
    readSecretGeneration: () => Promise.resolve(PARITY_SECRET.generation),
    readImage: () => Promise.resolve(undefined),
    ...overrides,
  };
}

export const PARITY_PREFIX = 'ghcr.io/org/';
const REF = `${PARITY_PREFIX}app@sha256:${'a'.repeat(64)}`;
const OUTSIDE_REF = `docker.io/x/app@sha256:${'a'.repeat(64)}`;

function buildPinCalls(): ParityCall[] {
  return ['dev-img', 'prod-img'].flatMap((name) => [
    buildPinCall(`${name} not held`, name, null),
    buildPinCall(`${name} held in the prefix`, name, REF),
    buildPinCall(`${name} held outside the prefix`, name, OUTSIDE_REF),
  ]);
}

function buildPinCall(title: string, name: string, heldRef: string | null): ParityCall {
  const held = heldRef === null ? undefined : { ref: heldRef };

  return {
    title,
    input: { name },
    readers: buildReaders({ readImage: () => Promise.resolve(held) }),
    targets: [{ on: 'image', name, ref: heldRef, sourceImp: null, held: true }],
  };
}

function buildAddCalls(): ParityCall[] {
  return ['dev-img', 'prod-img'].flatMap((name) => [
    buildAddCall(`${name} by ref`, name, REF, null),
    buildAddCall(`${name} by ref outside the prefix`, name, OUTSIDE_REF, null),
    buildAddCall(`${name} by tag`, name, `${PARITY_PREFIX}app:latest`, null),
    buildAddCall(`${name} with no ref`, name, null, null),
    buildAddCall(`${name} from ${INSIDE.name}`, name, null, INSIDE),
    buildAddCall(`${name} from ${OUTSIDE.name}`, name, null, OUTSIDE),
    buildAddCall(`${name} by ref and from ${INSIDE.name}`, name, REF, INSIDE),
  ]);
}

function buildAddCall(
  title: string,
  name: string,
  ref: string | null,
  sourceImp: ImpAttributes | null,
): ParityCall {
  return {
    title,
    input: {
      name,
      ...(ref === null ? {} : { ref }),
      ...(sourceImp === null ? {} : { imp: sourceImp.name }),
    },
    readers: buildReaders(),
    targets: [{ on: 'image', name, ref, sourceImp, held: false }],
  };
}

function buildGrantCalls(): ParityCall[] {
  return [INSIDE, OUTSIDE].flatMap((imp) => [
    buildGrantCall(imp, PARITY_SECRET),
    buildGrantCall(imp, { name: PARITY_SECRET.name, generation: null }),
    buildGrantCall(imp, { name: 'other', generation: 'g9' }),
  ]);
}

function buildGrantCall(
  imp: ImpAttributes,
  secret: Readonly<{ name: string; generation: string | null }>,
): ParityCall {
  return {
    title: `${secret.name} at ${secret.generation ?? 'no generation'} on ${imp.name}`,
    input: { name: imp.name, secret: secret.name },
    readers: buildReaders({ readSecretGeneration: () => Promise.resolve(secret.generation) }),
    targets: [{ on: 'grant', imps: [imp], secret }],
  };
}

// A create may name no imp, and impd then picks a name that no pattern reaches.
function buildCreateCalls(): ParityCall[] {
  return [
    ...[INSIDE, OUTSIDE].map((imp) => ({
      title: `names ${imp.name}`,
      input: { name: imp.name },
      readers: buildReaders(),
      targets: [buildCreateTarget(imp.name)],
    })),
    {
      title: 'names no imp',
      input: {},
      readers: buildReaders(),
      targets: [buildCreateTarget('imp-x1')],
    },
  ];
}

function buildCreateTarget(name: string): Target {
  return { on: 'create', creates: { name, project: null, labels: {} } };
}

function buildForkCalls(): ParityCall[] {
  return [INSIDE, OUTSIDE].flatMap((source) =>
    [INSIDE, OUTSIDE].map((created) => ({
      title: `from ${source.name} to ${created.name}`,
      input: { source: source.name, name: created.name },
      readers: buildReaders(),
      targets: [buildImpsTarget(source, true), buildCreateTarget(created.name)],
    })),
  );
}

function buildImpsTarget(imp: ImpAttributes, forksOrMoves: boolean): Target {
  return forksOrMoves
    ? { on: 'imps', imps: [imp], becomes: null, forksOrMoves: true }
    : { on: 'imps', imps: [imp], becomes: null };
}

async function readToday(
  access: Readonly<CallerAccess>,
  caller: Caller,
  call: Readonly<ParityCall>,
): Promise<Outcome> {
  const refusal = await checkAccess(access, caller, call.input, call.readers);

  return { allowed: refusal === null, reason: refusal?.reason ?? null };
}

const NOW = 1_000_000;

function readDecided(
  access: Readonly<CallerAccess>,
  caller: Caller,
  call: Readonly<ParityCall>,
): Outcome {
  const principal = buildMockPrincipal({
    kind: caller.kind,
    grants: toLegacyGrants(caller),
    grantable: caller.grantable,
    imageRefPrefix: caller.imageRefPrefix,
  });

  for (const target of call.targets) {
    const decision = decide({ principal, scope: access.scope ?? 'manage', target, now: NOW });

    if (!decision.allowed) {
      return { allowed: false, reason: decision.reason };
    }
  }

  return { allowed: true, reason: null };
}
