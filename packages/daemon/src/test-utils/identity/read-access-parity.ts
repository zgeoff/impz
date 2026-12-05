import { callerContract, collectProcedureAccess } from '@impz/api';
import type { CallerAccess, ImpAttributes } from '@impz/api';
import { checkAccess, findDeclaredAccess } from '../../identity/auth/access-policy';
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
  readonly imp: string;
  readonly today: Outcome;
  readonly decided: Outcome;
}

// Runs every procedure with an access rule for the caller, on an imp that the name pattern `dev-*`
// reaches and one it misses, through checkAccess and through decide() over the caller's legacy
// grants. Returns each procedure and imp where the two answer differently.
export async function readAccessParity(overrides: Partial<Caller>): Promise<ParityMismatch[]> {
  const caller = buildMockCaller(overrides);

  const imps = [
    buildMockImpAttributes({ name: 'dev-a' }),
    buildMockImpAttributes({ name: 'prod-a' }),
  ];

  const mismatches: ParityMismatch[] = [];

  for (const entry of collectProcedureAccess(callerContract)) {
    const access = entry.access === null ? null : findDeclaredAccess({ access: entry.access });

    for (const imp of access === null ? [] : imps) {
      const today = await readToday(access, caller, imp);

      const decided = readDecided(access, caller, imp);

      if (today.allowed !== decided.allowed || today.reason !== decided.reason) {
        mismatches.push({ procedure: entry.path, imp: imp.name, today, decided });
      }
    }
  }

  return mismatches;
}

export const PARITY_SECRET = { name: 'token', generation: 'g2' };

const READERS = {
  readSecretGeneration: () => Promise.resolve(PARITY_SECRET.generation),
  readImage: () => Promise.resolve(undefined),
};

async function readToday(
  access: Readonly<CallerAccess> | null,
  caller: Caller,
  imp: ImpAttributes,
): Promise<Outcome> {
  const refusal = await checkAccess(access, caller, buildInput(access, imp), READERS);

  return { allowed: refusal === null, reason: refusal?.reason ?? null };
}

export const PARITY_PREFIX = 'ghcr.io/org/';
const REF = `${PARITY_PREFIX}app@sha256:${'a'.repeat(64)}`;

function buildInput(access: Readonly<CallerAccess> | null, imp: ImpAttributes): unknown {
  if (access?.on === 'image') {
    return { name: imp.name, ref: REF };
  }

  if (access?.on === 'grant') {
    return { name: imp.name, secret: PARITY_SECRET.name };
  }

  return Object.fromEntries(
    (access?.on === 'imp' ? access.fields : []).map((field) => [field, imp.name]),
  );
}

const NOW = 1_000_000;

function readDecided(
  access: Readonly<CallerAccess> | null,
  caller: Caller,
  imp: ImpAttributes,
): Outcome {
  const principal = buildMockPrincipal({
    kind: caller.kind,
    grants: toLegacyGrants(caller),
    grantable: caller.grantable,
    imageRefPrefix: caller.imageRefPrefix,
  });

  for (const target of buildTargets(access, imp)) {
    const decision = decide({ principal, scope: access?.scope ?? 'manage', target, now: NOW });

    if (!decision.allowed) {
      return { allowed: false, reason: decision.reason };
    }
  }

  return { allowed: true, reason: null };
}

function buildTargets(access: Readonly<CallerAccess> | null, imp: ImpAttributes): Target[] {
  if (access === null) {
    return [];
  }

  if (access.on === 'any' || access.on === 'host') {
    return [{ on: access.on }];
  }

  if (access.on === 'image') {
    const held = access.held === true;

    return [{ on: 'image', name: imp.name, ref: held ? null : REF, sourceImp: null, held }];
  }

  if (access.on === 'grant') {
    return [{ on: 'grant', imps: [imp], secret: PARITY_SECRET }];
  }

  const source: Target =
    access.noGrantable === true
      ? { on: 'imps', imps: [imp], becomes: null, forksOrMoves: true }
      : { on: 'imps', imps: [imp], becomes: null };

  // a fork names its new imp in `name`, which is a create target
  return access.fields.includes('source')
    ? [source, { on: 'create', creates: { name: imp.name, project: null, labels: {} } }]
    : [source];
}
