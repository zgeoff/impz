import { parseImpRef } from '@impz/api';
import type { CallerAccess, ImpAttributes } from '@impz/api';
import { buildUnknownImp } from '../../platform/caller/build-unknown-imp';
import type { Principal, Target } from '../../platform/caller/types';
import type { ImpRecord } from '../../platform/db/list-imps';
import { isInventoryBuilder } from '../../platform/db/to-imp-claim';
import { toMoveClaim } from '../../platform/db/to-move-claim';
import {
  buildForbiddenError,
  buildMovingError,
  buildNotFoundError,
} from '../../platform/errors/build-not-found-error';
import { ImpdError } from '../../platform/errors/impd-error';
import { buildImpsTarget } from './build-imps-target';
import { buildNamedAttributes } from './build-named-attributes';
import { findField } from './find-field';
import { decide } from './principal/decide';
import { readBecomes, readPlacement } from './read-placement';
import type { Placement } from './read-placement';
import type { CallAccessReaders, CallAccessRequest, ResolvedImps } from './types';

// Resolve the targets once so a credential refresh cannot follow a name to a different imp.
export async function readAccessCheck(call: CallAccessRequest, deps: CallAccessReaders) {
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
      const move = toMoveClaim(imp.record?.claim);
      const canSeeMoving = call.onClaimedImp === undefined && move !== null;

      const canSeeBuilderRefusal =
        imp.record !== undefined &&
        isInventoryBuilder(imp.record) &&
        (call.onClaimedImp === undefined ||
          call.onClaimedImp === 'refused' ||
          call.procedure === 'exec.ticket');

      if (
        (imp.record?.claim?.isHidden === true && !canSeeMoving && !canSeeBuilderRefusal) ||
        (call.onClaimedImp !== undefined && !imp.record)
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
      const claim = imp.record?.claim;
      const move = toMoveClaim(claim);
      const builder = imp.record !== undefined && isInventoryBuilder(imp.record);

      const isResolution =
        (call.procedure === 'moves.abort' && move !== null) ||
        (call.procedure === 'imps.remove' && builder);

      if (
        claim !== undefined &&
        !isResolution &&
        (call.onClaimedImp === 'refused' ||
          (call.procedure === 'exec.ticket' && builder) ||
          (call.onClaimedImp === undefined &&
            access.scope !== 'read' &&
            call.procedure !== 'grants.remove'))
      ) {
        if (
          move !== null &&
          (claim.refusal.code === 'ARRIVING' || claim.refusal.code === 'MOVED')
        ) {
          return buildMovingError(imp.text);
        }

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
  access: Readonly<CallerAccess>,
  input: unknown,
  deps: CallAccessReaders,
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
  deps: CallAccessReaders,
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
  deps: CallAccessReaders,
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

async function readGrantTargets(
  fields: readonly string[],
  secretField: string,
  input: unknown,
  deps: CallAccessReaders,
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

async function readForkTargets(input: unknown, deps: CallAccessReaders): Promise<CallTargets> {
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

// A refusal of a name that no imp has is the same NOT_FOUND as a hidden imp, whatever the scope.
function isAboutNamedImps(target: Readonly<Target>): boolean {
  return target.on === 'imps' || target.on === 'grant';
}
