import { parseImpRef } from '@impz/api';
import type { ImpAttributes, ImpRef } from '@impz/api';
import { toSettledResult, toTagged } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import * as z from 'zod';
import type {
  AnyCall,
  GrantCall,
  HostCall,
  ImageCall,
  Call as ImpCall,
  PartAccess,
  PartCaller,
  SecretRef,
} from '../api/types';
import { buildRefused } from '../core/tables/refused';
import type { ImpID, Trx } from '../core/tables/types';
import type { Check } from '../core/write-imp/ask';
import type { ImageRecord } from '../platform/db/create-image';
import type { ImpRecord } from '../platform/db/list-imps';
import { toImpAttributes } from '../platform/db/to-imp-attributes';
import {
  buildForbiddenError,
  buildMovingError,
  buildNotFoundError,
} from '../platform/errors/build-not-found-error';
import { ImpdError } from '../platform/errors/impd-error';
import { buildUnknownImp } from '../platform/principal/build-unknown-imp';
import { decide } from '../platform/principal/decide';
import type { Principal, Target } from '../platform/principal/types';
import { RamBudgetError } from '../vm/imps-contract/ram-budget-error';
import type { ProtectedImp } from '../vm/imps-contract/ram-budget-error';
import type { Access } from './procedure-access';
import { findField } from './procedure-access';
import { readBecomes, readPlacement } from './read-placement';
import type { Placement } from './read-placement';

interface CallAccessDeps {
  readonly readImp: (ref: Readonly<ImpRef>) => Promise<ImpRecord | undefined>;
  readonly readSecretGeneration: (name: string) => Promise<string | null>;
  readonly readImage: (name: string) => Promise<Pick<ImageRecord, 'ref'> | undefined>;
  readonly now: () => number;
}

interface Call {
  readonly procedure: string;
  readonly access: Readonly<Access> | null;
  readonly principal: Readonly<Principal>;
  readonly input: unknown;
  readonly onClaimedImp?: 'refused' | 'answers' | 'names no imp';
}

// The imps a call names that exist, by the field that names each.
export type ResolvedImps = Readonly<Record<string, ImpRecord>>;

// Refuses a call the caller's grants do not allow, and returns the imps the call names. An imp that
// no grant of the caller reaches, at any scope, fails as NOT_FOUND, the same as a reference to an
// imp that does not exist.
export async function requireCallAccess(
  call: Readonly<Call>,
  deps: Readonly<CallAccessDeps>,
): Promise<ResolvedImps> {
  const check = await readAccessCheck(call, deps);

  const result = check(call.principal, deps.now());

  if (result instanceof ImpdError) {
    throw result;
  }

  return result;
}

// Resolve the targets once so a credential refresh cannot follow a name to a different imp.
export async function readAccessCheck(
  call: Omit<Call, 'principal'>,
  deps: Omit<CallAccessDeps, 'now'>,
) {
  const access = call.access;

  if (access === null) {
    throw buildForbiddenError('this call has no access rule');
  }

  const read = await readCallTargets(call.procedure, access, call.input, deps);

  return (principal: Readonly<Principal>, now: number): ResolvedImps | ImpdError => {
    // a field the input leaves out has no reference to look for
    const named = read.named.filter((imp) => imp.text !== '');
    const absent = named.find((imp) => imp.record === undefined);

    for (const imp of named) {
      if (
        imp.record?.claim?.isHidden === true ||
        (call.onClaimedImp !== undefined &&
          (!imp.record || imp.record.moveState === 'receiving' || imp.record.moveState === 'moved'))
      ) {
        return buildNotFoundError('imp', imp.text);
      }

      const sight = decide({
        principal,
        scope: 'read',
        target: { on: 'imps', imps: [imp.attributes], becomes: null },
        now,
      });

      if (!sight.allowed && sight.reason === 'imp_out_of_scope') {
        return buildNotFoundError('imp', imp.text);
      }
    }

    for (const target of read.targets) {
      const decision = decide({ principal, scope: access.scope, target, now });

      if (!decision.allowed && absent !== undefined && isAboutNamedImps(target)) {
        return buildNotFoundError('imp', absent.text);
      }

      if (!decision.allowed) {
        return buildForbiddenError(decision.message, decision.reason, decision.closest);
      }
    }

    for (const imp of named) {
      if (imp.record?.moveState === 'sending' && call.onClaimedImp === 'refused') {
        return buildMovingError(imp.text);
      }

      const claim = imp.record?.claim;

      if (
        claim !== undefined &&
        (call.onClaimedImp === 'refused' ||
          (call.onClaimedImp === undefined &&
            access.scope !== 'read' &&
            call.procedure !== 'grants.remove'))
      ) {
        return new ImpdError(claim.refusal.code, claim.refusal);
      }
    }

    return Object.fromEntries(
      named.flatMap((imp) => (imp.record === undefined ? [] : [[imp.field, imp.record]])),
    );
  };
}

// An imp a call names, by the field and the reference text the caller gave.
interface NamedImp {
  readonly field: string;
  readonly text: string;
  readonly attributes: ImpAttributes;

  // undefined when no imp has the reference
  readonly record: ImpRecord | undefined;
}

interface CallTargets {
  // each imp the call names, which the caller must be able to see
  readonly named: readonly NamedImp[];
  readonly targets: readonly Target[];
}

async function readCallTargets(
  procedure: string,
  access: Readonly<Access>,
  input: unknown,
  deps: Omit<CallAccessDeps, 'now'>,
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
    return {
      named: [],
      targets: [buildCreateTarget(findField(input, 'name'), readPlacement(input), null)],
    };
  }

  if (procedure === 'imps.fork') {
    return readForkTargets(input, deps);
  }

  const named = await readNamedImps(access.fields, input, deps);

  const imps = named.map((imp) => imp.attributes);

  return {
    named,
    targets: [
      buildImpsTarget(
        imps,
        access.isCopied === true || access.noGrantable === true,
        readBecomes(procedure, input, imps),
      ),
    ],
  };
}

async function readImageTargets(
  held: boolean,
  input: unknown,
  deps: Omit<CallAccessDeps, 'now'>,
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
  const template = sourceImp?.attributes ?? (hasTemplate ? buildUnknownImp('') : null);

  return {
    named: sourceImp === undefined ? [] : [sourceImp],
    targets: [
      { on: 'image', name, ref: findField(input, 'ref'), sourceImp: template, held: false },
    ],
  };
}

// A field the input leaves out is read as the empty name, which only a grant on everything reaches.
// A field still on the name schema holds a plain name, which reads as the reference to the imp with
// no project.
function readNamedImps(
  fields: readonly string[],
  input: unknown,
  deps: Omit<CallAccessDeps, 'now'>,
): Promise<NamedImp[]> {
  return Promise.all(
    fields.map(async (field) => {
      const text = findField(input, field) ?? '';
      const ref = text === '' ? null : parseImpRef(text);
      const record = ref === null ? undefined : await deps.readImp(ref);

      return { field, text, attributes: buildNamedAttributes(text, ref, record), record };
    }),
  );
}

// An imp that no reference reaches is checked as one with the reference's project and name; an ID
// has neither, so it is checked as the empty name.
export function buildNamedAttributes(
  text: string,
  ref: Readonly<ImpRef> | null,
  record: Readonly<ImpRecord> | undefined,
): ImpAttributes {
  if (record !== undefined) {
    return toImpAttributes(record);
  }

  if (ref === null) {
    return buildUnknownImp(text);
  }

  return ref.kind === 'id' ? buildUnknownImp('') : buildUnknownImp(ref.name, ref.project);
}

async function readGrantTargets(
  fields: readonly string[],
  secretField: string,
  input: unknown,
  deps: Omit<CallAccessDeps, 'now'>,
): Promise<CallTargets> {
  const named = await readNamedImps(fields, input, deps);

  const imps = named.map((imp) => imp.attributes);
  const secret = findField(input, secretField);
  const generation = secret === null ? null : await deps.readSecretGeneration(secret);

  return {
    named,
    targets: [{ on: 'grant', imps, secret: { name: secret ?? '', generation } }],
  };
}

// A create that names no imp gets a name from impd, which no name pattern is promised to reach,
// so it is checked as the empty name, which only a grant on everything reaches. A fork takes the
// source's project and labels for each the input leaves out; a null project is not left out.
function buildCreateTarget(
  name: string | null,
  placement: Readonly<Placement>,
  source: Readonly<ImpAttributes> | null,
): Target {
  return {
    on: 'create',
    creates: {
      name: name ?? '',
      project: placement.project === undefined ? (source?.project ?? null) : placement.project,
      labels: placement.labels ?? source?.labels ?? {},
    },
  };
}

async function readForkTargets(
  input: unknown,
  deps: Omit<CallAccessDeps, 'now'>,
): Promise<CallTargets> {
  const sources = await readNamedImps(['source'], input, deps);

  const [source] = sources;

  const created = buildCreateTarget(
    findField(input, 'name'),
    readPlacement(input),
    source?.attributes ?? null,
  );

  return {
    named: sources,
    targets: [
      buildImpsTarget(
        sources.map((imp) => imp.attributes),
        true,
        null,
      ),
      created,
    ],
  };
}

function buildImpsTarget(
  imps: readonly ImpAttributes[],
  forksOrMoves: boolean,
  becomes: Readonly<ImpAttributes> | null,
): Target {
  return forksOrMoves
    ? { on: 'imps', imps, becomes, forksOrMoves: true }
    : { on: 'imps', imps, becomes };
}

// A refusal of a name that no imp has is the same NOT_FOUND as a hidden imp, whatever the scope.
function isAboutNamedImps(target: Readonly<Target>): boolean {
  return target.on === 'imps' || target.on === 'grant';
}

function toRefusal(decision: ReturnType<typeof decide>) {
  return decision.allowed
    ? null
    : buildRefused('FORBIDDEN', decision.message, {
        reason: decision.reason,
        closest: z.json().parse(decision.closest),
      });
}

export function buildCallerAccess(principal: Readonly<Principal>): PartCaller['access'] {
  const decideImp: PartCaller['access']['decideImp'] = (imp, scope, now) =>
    toRefusal(
      decide({ principal, scope, target: { on: 'imps', imps: [imp], becomes: null }, now }),
    );

  return {
    decideImp,
    canSee: (imp, now) => !imp.isHidden && decideImp(imp, 'read', now) === null,
    isHostManager: (now) =>
      decide({ principal, scope: 'manage', target: { on: 'host' }, now }).allowed,
  };
}

interface AuthorizedCall extends Call {
  readonly resolved: ResolvedImps;
  readonly readCredential: PartAccess['readCredential'];
  readonly now: () => number;
}

export function buildCheckedCall(
  options: AuthorizedCall,
  common: AnyCall,
): HostCall | ImpCall | GrantCall | ImageCall {
  const access = options.access;
  const principal = options.principal;
  const resolved = options.resolved;
  const input = options.input;

  invariant(access, 'Missing procedure access.');

  const check = async (trx: Trx, target: Target, reference?: string) => {
    const live = await toSettledResult(options.readCredential(trx, principal, options.now()));

    if (live.status === 'rejected') {
      const error: unknown = live.reason;

      if (
        error instanceof ImpdError &&
        (error.code === 'UNAUTHORIZED' || error.code === 'FORBIDDEN')
      ) {
        return buildRefused(String(error.code), error.message);
      }

      throw error;
    }

    const current = { principal: live.value.principal, now: live.value.nowMs };

    if (target.on === 'imps' || target.on === 'grant') {
      invariant(reference !== undefined, 'Expected an imp reference.');

      const sight = decide({
        ...current,
        scope: 'read',
        target: { on: 'imps', imps: target.imps, becomes: null },
      });

      if (!sight.allowed && sight.reason === 'imp_out_of_scope') {
        return buildRefused('NOT_FOUND', buildNotFoundError('imp', reference).message, {
          kind: 'imp',
          name: reference,
        });
      }
    }

    return toRefusal(decide({ ...current, scope: access.scope, target }));
  };

  if (access.on === 'host' || access.on === 'any') {
    return { ...common, by: (trx: Trx) => check(trx, { on: access.on }) };
  }

  if (access.on === 'image') {
    const by: ImageCall['by'] = (trx, ask, held) =>
      check(trx, {
        on: 'image',
        name: ask.name,
        ref: ask.does === 'pin' ? (held?.ref ?? null) : ask.ref,
        held: ask.does === 'pin',
        sourceImp: null,
      });

    return { ...common, by };
  }

  const [field] = access.fields;

  invariant(field !== undefined && field !== '', `Expected a target for ${options.procedure}`);

  const row = resolved[field];
  const name = findField(input, field) ?? '';

  if (row === undefined) {
    throw buildNotFoundError('imp', name);
  }

  const impID = toTagged<ImpID>(row.id);

  const checkImp =
    (secret?: SecretRef): Check =>
    (trx, imp) => {
      if (imp.id !== impID || imp.claim?.isHidden === true) {
        return Promise.resolve(
          buildRefused('NOT_FOUND', 'The imp no longer exists.', { kind: 'imp', name }),
        );
      }

      const attributes: ImpAttributes = {
        id: imp.id,
        name: imp.name,
        labels: imp.labels,
        project: imp.project,
        owner: imp.owner,
      };

      if (secret !== undefined) {
        return check(trx, { on: 'grant', imps: [attributes], secret }, name);
      }

      return check(
        trx,
        buildImpsTarget(
          [attributes],
          access.on === 'imp' && access.isCopied === true,
          readBecomes(options.procedure, input, [attributes]),
        ),
        name,
      );
    };

  const by = checkImp();

  if (access.on === 'grant') {
    const expected = findField(input, access.secretField);

    return {
      ...common,
      impID,
      by,
      byGrant: {
        imp: by,
        secret: (secret) =>
          secret.name === expected
            ? checkImp(secret)
            : () =>
                Promise.resolve(buildRefused('FORBIDDEN', 'The grant names a different secret.')),
      },
    };
  }

  return { ...common, impID, by };
}

interface Viewer {
  readonly principal: Readonly<Principal>;
  readonly nowMs: number;
}

export function toCallerError(error: unknown, viewer: Readonly<Viewer> | null): unknown {
  if (!(error instanceof RamBudgetError)) {
    return error;
  }

  const data: unknown = error.data;
  const base = typeof data === 'object' && data !== null ? data : {};

  return new ImpdError(error.code, {
    message: error.message,
    data: { ...base, ...buildVisibleProtected(viewer, error.protectedImps) },
    cause: error.cause,
  });
}

function buildVisibleProtected(viewer: Readonly<Viewer> | null, imps: readonly ProtectedImp[]) {
  const visible =
    viewer === null
      ? []
      : imps.filter(
          (imp) =>
            decide({
              principal: viewer.principal,
              scope: 'manage',
              now: viewer.nowMs,
              target: { on: 'imps', imps: [imp.attributes], becomes: null },
            }).allowed,
        );

  return {
    protected: visible.map((imp) => ({
      name: imp.name,
      ramMib: imp.ramMib,
      leased: imp.leased,
      busy: imp.busy,
    })),
    protectedHidden: imps.length - visible.length,
  };
}
