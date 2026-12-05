import type { ImpAttributes } from '@impz/api';
import type { Access } from '../identity/auth/access-policy';
import { findField } from '../identity/auth/access-policy';
import type { ImageRecord } from '../platform/db/create-image';
import type { ImpRecord } from '../platform/db/list-imps';
import { toImpAttributes } from '../platform/db/to-imp-attributes';
import { buildForbiddenError, buildNotFoundError } from '../platform/errors/build-not-found-error';
import type { Caller } from '../platform/principal/caller';
import { decide } from '../platform/principal/decide';
import { toPrincipal } from '../platform/principal/to-principal';
import type { Target } from '../platform/principal/types';

interface CallAccessDeps {
  readonly readImp: (name: string) => Promise<ImpRecord | undefined>;
  readonly readSecretGeneration: (name: string) => Promise<string | null>;
  readonly readImage: (name: string) => Promise<Pick<ImageRecord, 'ref'> | undefined>;
  readonly hostId: string;
  readonly now: () => number;
}

interface Call {
  readonly procedure: string;
  readonly access: Readonly<Access> | null;
  readonly caller: Readonly<Caller>;
  readonly input: unknown;
}

// Refuses a call the caller's grants do not allow. An imp that no grant of the caller reaches, at
// any scope, fails as NOT_FOUND, the same as a name that does not exist.
export async function requireCallAccess(
  call: Readonly<Call>,
  deps: Readonly<CallAccessDeps>,
): Promise<void> {
  const access = call.access;

  if (access === null) {
    throw buildForbiddenError('this call has no access rule');
  }

  const principal = toPrincipal(call.caller, deps.hostId);

  const read = await readCallTargets(call.procedure, access, call.input, deps);

  // a field the input leaves out has no name to look for
  const named = read.named.filter((imp) => imp.name !== '');
  const absent = named.find((imp) => imp.id === '');

  for (const imp of named) {
    const sight = decide({
      principal,
      scope: 'read',
      target: { on: 'imps', imps: [imp], becomes: null },
      now: deps.now(),
    });

    if (!sight.allowed && sight.reason === 'imp_out_of_scope') {
      throw buildNotFoundError('imp', imp.name);
    }
  }

  for (const target of read.targets) {
    const decision = decide({ principal, scope: access.scope, target, now: deps.now() });

    if (!decision.allowed && absent !== undefined && isAboutNamedImps(target)) {
      throw buildNotFoundError('imp', absent.name);
    }

    if (!decision.allowed) {
      throw buildForbiddenError(decision.message, decision.reason, decision.closest);
    }
  }
}

interface CallTargets {
  // each imp the call names, which the caller must be able to see; one with an empty ID has no
  // imp behind its name
  readonly named: readonly ImpAttributes[];
  readonly targets: readonly Target[];
}

async function readCallTargets(
  procedure: string,
  access: Readonly<Access>,
  input: unknown,
  deps: Readonly<CallAccessDeps>,
): Promise<CallTargets> {
  if (access.on === 'any' || access.on === 'host') {
    return { named: [], targets: [{ on: access.on }] };
  }

  if (access.on === 'image') {
    return readImageTargets(access.held === true, input, deps);
  }

  if (access.on === 'grant') {
    return readGrantTargets(access.fields, access.secretField, input, deps);
  }

  if (procedure === 'imps.create') {
    return { named: [], targets: [buildCreateTarget(findField(input, 'name'), null)] };
  }

  if (procedure === 'imps.fork') {
    return readForkTargets(input, deps);
  }

  const imps = await readNamedImps(access.fields, input, deps);

  return { named: imps, targets: [buildImpsTarget(imps, access.noGrantable === true)] };
}

async function readImageTargets(
  held: boolean,
  input: unknown,
  deps: Readonly<CallAccessDeps>,
): Promise<CallTargets> {
  const name = findField(input, 'name') ?? '';

  if (held) {
    const image = name === '' ? undefined : await deps.readImage(name);

    return {
      named: [],
      targets: [{ on: 'image', name, ref: image?.ref ?? null, sourceImp: null, held: true }],
    };
  }

  const hasTemplate = typeof input === 'object' && input !== null && 'imp' in input;
  const templateFields = hasTemplate ? ['imp'] : [];

  const [sourceImp] = await readNamedImps(templateFields, input, deps);

  // an `imp` that is not a name still marks a template, which no limited caller may add
  const template = sourceImp ?? (hasTemplate ? buildUnknownImp('') : null);

  return {
    named: sourceImp === undefined ? [] : [sourceImp],
    targets: [
      { on: 'image', name, ref: findField(input, 'ref'), sourceImp: template, held: false },
    ],
  };
}

// A field the input leaves out is read as the empty name, which only a grant on everything reaches.
function readNamedImps(
  fields: readonly string[],
  input: unknown,
  deps: Readonly<CallAccessDeps>,
): Promise<ImpAttributes[]> {
  const names = fields.map((field) => findField(input, field) ?? '');

  return Promise.all(
    names.map(async (name) => {
      if (name === '') {
        return buildUnknownImp(name);
      }

      const record = await deps.readImp(name);

      return record === undefined ? buildUnknownImp(name) : toImpAttributes(record);
    }),
  );
}

// A name with no imp behind it is checked as an imp with no project, so a caller sees it only
// when a grant reaches an imp of that name; an empty name is no imp's name.
function buildUnknownImp(name: string): ImpAttributes {
  return { id: '', name, project: null, owner: null, labels: {} };
}

async function readGrantTargets(
  fields: readonly string[],
  secretField: string,
  input: unknown,
  deps: Readonly<CallAccessDeps>,
): Promise<CallTargets> {
  const imps = await readNamedImps(fields, input, deps);

  const secret = findField(input, secretField);
  const generation = secret === null ? null : await deps.readSecretGeneration(secret);

  return {
    named: imps,
    targets: [{ on: 'grant', imps, secret: { name: secret ?? '', generation } }],
  };
}

// A create that names no imp gets a name from impd, which no name pattern is promised to reach,
// so it is checked as the empty name, which only a grant on everything reaches. A fork starts with its source's project and labels.
function buildCreateTarget(name: string | null, source: Readonly<ImpAttributes> | null): Target {
  return {
    on: 'create',
    creates: { name: name ?? '', project: source?.project ?? null, labels: source?.labels ?? {} },
  };
}

async function readForkTargets(
  input: unknown,
  deps: Readonly<CallAccessDeps>,
): Promise<CallTargets> {
  const sources = await readNamedImps(['source'], input, deps);

  const [source] = sources;
  const created = buildCreateTarget(findField(input, 'name'), source ?? null);

  return { named: sources, targets: [buildImpsTarget(sources, true), created] };
}

function buildImpsTarget(imps: readonly ImpAttributes[], forksOrMoves: boolean): Target {
  return forksOrMoves
    ? { on: 'imps', imps, becomes: null, forksOrMoves: true }
    : { on: 'imps', imps, becomes: null };
}

// A refusal of a name that no imp has is the same NOT_FOUND as a hidden imp, whatever the scope.
function isAboutNamedImps(target: Readonly<Target>): boolean {
  return target.on === 'imps' || target.on === 'grant';
}
