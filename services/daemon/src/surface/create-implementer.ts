import { ImpSchema, formatImpRef, legacyCallerContract, parseImpRef } from '@impz/api';
import type { Imp, ImpRef, Scope } from '@impz/api';
import { wrapAsyncIteratorPreservingEventMeta } from '@orpc/client';
import { Procedure, implement, walkProcedureContractsSync } from '@orpc/server';
import type { ErrorMap, Middleware, ProcedureContract, Router, Schema } from '@orpc/server';
import { isRecord, toSettledResult } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import * as z from 'zod';
import { answerChange } from '../api/answer-change';
import { resolveRefusal } from '../api/resolve-refusal';
import { runPartProcedure } from '../api/run-part-procedure';
import type {
  AnyCall,
  Caller,
  OpenCall,
  PairedProcedure,
  PartAccess,
  PartCaller,
  ProcedureRegistry,
} from '../api/types';
import { StopRefusalError } from '../core/life/stop/stop-refusal-error';
import type { Principal } from '../platform/caller/types';
import type { ImpRecord } from '../platform/db/list-imps';
import type { ImpQueries } from '../platform/db/open-database';
import { requireLiveCredential } from '../platform/db/require-live-credential';
import type { LiveGuard } from '../platform/db/types';
import { buildCredentialGoneError } from '../platform/errors/build-credential-gone-error';
import { buildBuilderError, buildNotFoundError } from '../platform/errors/build-not-found-error';
import { ImpdError, isImpdError } from '../platform/errors/impd-error';
import { findImpName, toAuditedImp } from '../services/access/audit/api-audit';
import type { AuditedImp } from '../services/access/audit/api-audit';
import { isCallerLive } from '../services/access/auth/revocations';
import { buildCallerAccess } from '../services/access/build-caller-access';
import { toCallerError } from '../services/access/to-caller-error';
import type { RouterDeps } from './create-router';
import { findDeclaredAccess, isAuditedAccess, isRefusalAuditedAccess } from './procedure-access';
import { readChangedImps } from './read-changed-imps';
import { buildCheckedCall, readAccessCheck, requireCallAccess } from './require-call-access';
import type { ResolvedImps } from './require-call-access';
import { toInternalError } from './to-internal-error';
import { toORPCError } from './to-orpc-error';

export interface RpcContext {
  readonly principal: Principal;
  readonly ends: AbortSignal | null;
}

export type RpcImplementer = ReturnType<typeof createImplementer>;

interface ImplementerDeps {
  readonly db: ImpQueries;
  readonly broker: Pick<RouterDeps['broker'], 'readSecretGeneration'>;
  readonly imps: Pick<RouterDeps['imps'], 'readImpRecordByRef'>;
  readonly images: Pick<RouterDeps['images'], 'readImage'>;
  readonly audit: Pick<RouterDeps['audit'], 'record'>;
  readonly now: () => number;
}

export function createImplementer(deps: ImplementerDeps, registry?: ProcedureRegistry) {
  return implement(legacyCallerContract)
    .$context<RpcContext>()
    .use(createAccessMiddleware(deps, registry));
}

export function buildPartCaller(caller: Caller): PartCaller {
  return { ...caller, access: buildCallerAccess(caller.principal) };
}

export interface AuditDetail {
  value: string | null;

  // the imp a call made or reached, when its input names none
  imp?: AuditedImp | null;
}

interface CheckedContext {
  readonly auditDetail: AuditDetail;
  readonly principal: Principal;
  readonly nowMs: number;
  readonly imps: ResolvedImps;
  readonly requireLive: LiveGuard;
  readonly scope: Scope | null;
}

const ErrorMapSchema = z.record(z.string(), z.object({ data: z.unknown().optional() }));

function createAccessMiddleware(
  deps: ImplementerDeps,
  registry: ProcedureRegistry | undefined,
  part?: PairedProcedure,
): Middleware<RpcContext, CheckedContext, unknown, unknown, ErrorMap> {
  return async (options, input) => {
    const procedure = part?.path ?? options.path.join('.');
    const principal = options.context.principal;

    // the check and the handler decide at this one instant, so a credential that expires
    // between them stays allowed for the whole call
    const nowMs = deps.now();
    const access = findDeclaredAccess(options.procedure['~orpc'].meta);

    // each imp is read once, for the access check, the builder refusal and the audit
    const reads = new Map<string, Promise<ImpRecord | undefined>>();

    const readImp = (ref: Readonly<ImpRef>): Promise<ImpRecord | undefined> => {
      const key = ref.kind === 'id' ? ref.id : `${ref.project ?? ''}/${ref.name}`;
      const read = reads.get(key) ?? deps.imps.readImpRecordByRef(ref);

      reads.set(key, read);

      return read;
    };

    const requireAccess = async (): Promise<CheckedContext> => {
      const check = await readAccessCheck(
        {
          procedure,
          access,
          input,
          ...(part && { onClaimedImp: part.declaration.rules.onClaimedImp }),
        },
        {
          readImp,
          readSecretGeneration: deps.broker.readSecretGeneration,
          readImage: deps.images.readImage,
        },
      );

      const initial = check(principal, nowMs);
      const live = part === undefined ? { principal, nowMs } : await requireLive();

      // A refreshed token can change both permission to act and permission to see a refusal.
      const resolved = live.principal === principal ? initial : check(live.principal, live.nowMs);

      if (resolved instanceof ImpdError) {
        throw resolved;
      }

      for (const text of readChangedImps(procedure, access, input)) {
        const ref = parseImpRef(text);
        const imp = ref === null ? undefined : await readImp(ref);

        if (imp?.kind === 'builder') {
          throw buildBuilderError(formatImpRef(imp));
        }
      }

      return { auditDetail, ...live, imps: resolved, requireLive, scope: access?.scope ?? null };
    };

    // A handler runs this at its write, or hands it to the service that writes, which runs it
    // first in its transaction. `nowMs` is the access check's instant: this reads the clock
    // again, so a credential that expired while the call waited is refused.
    const requireLive: LiveGuard = (queries = deps.db) =>
      requireLiveCredential(queries, principal, deps.now());

    const auditDetail: AuditDetail = { value: null };
    const startedAt = deps.now();

    // read before the call, so a destroy still records the imp it removed
    const audited = isAuditedAccess(access) || isRefusalAuditedAccess(access);

    const read = audited
      ? await toSettledResult(readAuditedImp(procedure, input, readImp, access))
      : null;

    const imp =
      read?.status === 'rejected' ? unresolvedImp(procedure, input, access) : (read?.value ?? null);

    const buildCall = (touched: Readonly<AuditedImp> | null) => ({
      procedure,
      actor: principal,
      imp: auditDetail.imp ?? touched,
      startedAt,
      detail: auditDetail.value,
    });

    const toApiError = (error: unknown) => {
      const viewer = { principal, nowMs };

      return toORPCError(toCallerError(error, viewer));
    };

    const resolveError = async (error: unknown) => {
      if (!(error instanceof StopRefusalError)) {
        return toApiError(error);
      }

      invariant(registry, 'A stop refusal needs registered handlers.');

      const live = await toSettledResult(requireLive());

      if (live.status === 'rejected') {
        return toApiError(live.reason);
      }

      const shown = await resolveRefusal(error.refusal, {
        path: procedure,
        errors: ErrorMapSchema.parse(options.procedure['~orpc'].errorMap),
        refusals: registry.refusals,
        caller: buildPartCaller({
          principal: live.value.principal,
          ended: options.context.ends ?? new AbortController().signal,
        }),
      });

      return toORPCError(shown);
    };

    // the read failed, so the call never ran; it still leaves its row, by the name it was given
    if (read?.status === 'rejected') {
      deps.audit.record(buildCall(imp), read.reason);
      throw toApiError(read.reason);
    }

    if (!isAuditedAccess(access)) {
      const context = await requireAccess().catch(async (error: unknown) => {
        if (isRefusalAuditedAccess(access)) {
          deps.audit.record(buildCall(imp), error);
        }

        throw await resolveError(error);
      });

      try {
        const result = await options.next({ context });

        return withStreamErrors(result, toApiError);
      } catch (error) {
        // a call that audits only its refusals leaves a row when its credential went while it ran
        if (
          isRefusalAuditedAccess(access) &&
          (isImpdError(error, 'UNAUTHORIZED') || isImpdError(error, 'FORBIDDEN'))
        ) {
          deps.audit.record(buildCall(imp), error);
        }

        throw await resolveError(error);
      }
    }

    try {
      const context = await requireAccess();
      const result = await options.next({ context });

      deps.audit.record(buildCall(toMadeImp(procedure, imp, result.output)), null);

      return withStreamErrors(result, toApiError);
    } catch (error) {
      deps.audit.record(buildCall(imp), error);
      throw await resolveError(error);
    }
  };
}

// a procedure that makes an imp names a new one, which no existing imp is read for
const NEW_NAME_PROCEDURES: ReadonlySet<string> = new Set(['imps.create', 'imps.fork']);

// The imp a call names, read before it runs. A new name is never read: it names the imp the call
// makes, in its source's project for a fork.
async function readAuditedImp(
  procedure: string,
  input: unknown,
  readImp: (ref: Readonly<ImpRef>) => Promise<ImpRecord | undefined>,
  access: Parameters<typeof findImpName>[2],
): Promise<AuditedImp | null> {
  const text = findImpName(procedure, input, access);

  if (!NEW_NAME_PROCEDURES.has(procedure)) {
    const ref = text === null ? null : parseImpRef(text);
    const record = ref === null ? undefined : await readImp(ref);

    return toAuditedImp(text, record);
  }

  const sourceText = procedure === 'imps.fork' ? findStringField(input, 'source') : null;
  const sourceRef = sourceText === null ? null : parseImpRef(sourceText);
  const source = sourceRef === null ? undefined : await readImp(sourceRef);

  return toNewAuditedImp(text, sourceText, source, findStringField(input, 'project'));
}

function findStringField(value: unknown, key: string): string | null {
  if (typeof value !== 'object' || value === null) {
    return null;
  }

  const field: unknown = Reflect.get(value, key);

  return typeof field === 'string' ? field : null;
}

// The imp a create or a fork makes, which has no ID yet, in the project the input names. A fork
// that names none lands in its source's project, so one whose source no read found by ID records
// no imp rather than the new name with no project.
function toNewAuditedImp(
  text: string | null,
  sourceText: string | null,
  source: Readonly<ImpRecord> | undefined,
  project: string | null,
): AuditedImp | null {
  if (text === null) {
    return null;
  }

  if (sourceText === null) {
    return { id: null, project, name: text };
  }

  const placed = toAuditedImp(sourceText, source);

  return placed === null ? null : { id: null, project: project ?? placed.project, name: text };
}

// The imp a call names when reading it failed: the names the call spelled, with no ID.
function unresolvedImp(
  procedure: string,
  input: unknown,
  access: Parameters<typeof findImpName>[2],
): AuditedImp | null {
  const text = findImpName(procedure, input, access);

  if (!NEW_NAME_PROCEDURES.has(procedure)) {
    return toAuditedImp(text, undefined);
  }

  const sourceText = procedure === 'imps.fork' ? findStringField(input, 'source') : null;

  return toNewAuditedImp(text, sourceText, undefined, findStringField(input, 'project'));
}

// a stream's error comes after the procedure returned, outside the catch above
function withStreamErrors<T extends { readonly output: unknown }>(
  result: T,
  toApiError: (error: unknown) => unknown,
): T {
  if (!isAsyncIterator(result.output)) {
    return result;
  }

  const output = wrapAsyncIteratorPreservingEventMeta(result.output, {
    mapError: (failure) => toInternalError(toApiError(failure)),
  });

  return { ...result, output };
}

function isAsyncIterator(value: unknown): value is AsyncIterator<unknown> {
  return typeof value === 'object' && value !== null && Symbol.asyncIterator in value;
}

// The imp a fork made takes its ID, name and project from the call's own result; any other call
// keeps the imp it named.
function toMadeImp(
  procedure: string,
  named: Readonly<AuditedImp> | null,
  output: unknown,
): AuditedImp | null {
  if (procedure !== 'imps.fork') {
    return named;
  }

  const id = findStringField(output, 'id');
  const name = findStringField(output, 'name');

  return id === null || name === null
    ? named
    : { id, project: findStringField(output, 'project'), name };
}

interface CallContext extends CheckedContext, RpcContext {}

interface ProcedureRequest {
  readonly procedure: PairedProcedure;
  readonly input: unknown;
  readonly context: CallContext;
  readonly signal: AbortSignal | undefined;
}

function createProcedureCall(
  deps: ProcedureDeps,
  call: ProcedureRequest,
  readView: (viewer: CallContext, imp: Promise<Imp>) => Promise<Imp>,
) {
  const context = call.context;
  const input = call.input;
  const procedure = call.procedure;
  const rules = procedure.declaration.rules;
  const ended = context.ends ?? new AbortController().signal;

  const waitSeconds =
    isRecord(input) && typeof input['waitSeconds'] === 'number' ? input['waitSeconds'] : 0;

  const common: AnyCall = {
    caller: buildPartCaller({ principal: context.principal, ended }),
    holder: context.principal.id.sub,
    signal:
      rules.whenCallerLeaves === 'ends' && call.signal
        ? AbortSignal.any([ended, call.signal])
        : ended,
    answer: (begun, show) => answerChange({ clock: deps.clock, waitSeconds }, begun, show),
    showImp: async (id) => {
      const live = await context.requireLive();

      const seen = await requireCallAccess(
        {
          procedure: 'imps.get',
          onClaimedImp: 'answers',
          access: { on: 'imp', scope: 'read', fields: ['name'] },
          principal: live.principal,
          input: { name: id },
        },
        {
          readImp: deps.imps.readImpRecordByRef,
          readSecretGeneration: deps.broker.readSecretGeneration,
          readImage: deps.images.readImage,
          now: () => live.nowMs,
        },
      );

      const imp = seen['name'];

      if (imp === undefined || imp.id !== id) {
        throw buildNotFoundError('imp', id);
      }

      const view = await readView(
        { ...context, ...live },
        deps.imps.readImp({ kind: 'resolved', imp, caller: live.principal }),
      );

      invariant(view.id === id, 'A different imp took this name.');

      return ImpSchema.parseAsync(view);
    },
  };

  const access = findDeclaredAccess({ access: rules.access });

  return buildCheckedCall(
    {
      procedure: procedure.path,
      access,
      principal: context.principal,
      input,
      resolved: context.imps,
      readCredential: deps.apiParts.readCredential,
      readLive: async () => {
        const live = await toSettledResult(context.requireLive());

        if (!isCallerLive(deps.revocations, context.principal)) {
          throw buildCredentialGoneError();
        }

        if (live.status === 'rejected') {
          throw live.reason;
        }

        return live.value;
      },
      recordImp: (imp) => {
        context.auditDetail.imp = imp;
      },
      now: deps.now,
    },
    common,
  );
}

type Contract = ProcedureContract<Schema<unknown, unknown>, Schema<unknown, unknown>, ErrorMap>;

interface ProcedureDeps extends ImplementerDeps {
  readonly apiParts: PartAccess;
  readonly revocations: RouterDeps['revocations'];
  readonly clock: RouterDeps['clock'];
  readonly imps: Pick<RouterDeps['imps'], 'readImpRecordByRef' | 'readImp'>;
}

interface BindingOptions {
  readonly deps: ProcedureDeps;
  readonly readView: (viewer: CallContext, imp: Promise<Imp>) => Promise<Imp>;
}

export function bindProcedures<Legacy extends Readonly<Record<string, Router<RpcContext>>>>(
  legacy: Legacy,
  registry: ProcedureRegistry,
  contract: Parameters<typeof walkProcedureContractsSync>[0],
  bindings: BindingOptions,
) {
  const deps = bindings.deps;
  const router = { ...legacy };
  const open: Record<string, Router<OpenCall>> = {};

  const contracts = new Map<string, Contract>();

  walkProcedureContractsSync(contract, (entry, path) => {
    invariant(
      !(entry instanceof Procedure),
      'Expected a declaration, not an implemented procedure.',
    );

    contracts.set(path.join('.'), entry);
  });

  for (const procedure of registry.procedures) {
    const path = procedure.path;
    const entry = contracts.get(path);

    invariant(entry, `No procedure declaration for ${path}`);

    const metadata = entry['~orpc'];

    for (const code of Object.keys(metadata.errorMap)) {
      invariant(
        !registry.tailored.has(code) || registry.refusals.has(code),
        `${path} missing refusal handler: ${code}`,
      );
    }

    const binding = { procedure, errors: metadata.errorMap, refusals: registry.refusals };

    if (procedure.declaration.rules.access.on === 'none') {
      const handler = implement({ entry })
        .$context<OpenCall>()
        .entry.handler((options) => {
          const context =
            procedure.declaration.rules.whenCallerLeaves === 'ends'
              ? options.context
              : { ...options.context, signal: new AbortController().signal };

          return runPartProcedure(binding, options.input, context);
        });

      addHandler(open, path, handler);
    } else {
      const handler = implement({ entry })
        .$context<RpcContext>()
        .entry.use(createAccessMiddleware(deps, registry, procedure))
        .handler((options) => {
          const call = createProcedureCall(
            deps,
            { procedure, input: options.input, context: options.context, signal: options.signal },
            bindings.readView,
          );

          return runPartProcedure(binding, options.input, call);
        });

      // Parse before checking access, and check the output inside the audit middleware.
      const spec = handler['~orpc'];

      addHandler(
        router,
        path,
        new Procedure({
          ...spec,
          orderedMiddlewares: spec.orderedMiddlewares.map((item) => ({
            middleware: item.middleware,
            inputSchemasLengthAtUse: item.inputSchemasLengthAtUse,
            outputSchemasLengthAtUse: 0,
          })),
        }),
      );
    }
  }

  return { router, open };
}

function addHandler(root: object, path: string, handler: object): void {
  const keys = path.split('.');
  const last = keys.pop();

  invariant(last !== undefined && last !== '', `Invalid procedure path ${path}`);

  let current = root;

  for (const key of keys) {
    const child: unknown = Object.hasOwn(current, key) ? Reflect.get(current, key) : {};

    invariant(
      typeof child === 'object' && child !== null && !(child instanceof Procedure),
      `Procedure collides with ${path}`,
    );

    const branch = { ...child };

    Object.defineProperty(current, key, {
      value: branch,
      writable: true,
      enumerable: true,
      configurable: true,
    });

    current = branch;
  }

  invariant(!Object.hasOwn(current, last), `Duplicate handler ${path}`);

  Object.defineProperty(current, last, { value: handler, enumerable: true });
}
