import { ImpSchema, legacyCallerContract } from '@impz/api';
import type { Imp, ProcedureMeta } from '@impz/api';
import { wrapAsyncIteratorPreservingEventMeta } from '@orpc/client';
import { Procedure, implement, walkProcedureContractsSync } from '@orpc/server';
import type { ErrorMap, Middleware, ProcedureContract, Router, Schema } from '@orpc/server';
import { isRecord, toSettledResult } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import * as z from 'zod';
import { answerChange } from '../api/answer-change';
import { resolveRefusal } from '../api/resolve-refusal';
import { runPartProcedure } from '../api/run-part-procedure';
import type { AnyCall, OpenCall, PairedProcedure, ProcedureRegistry } from '../api/types';
import { StopRefusalError } from '../core/life/stop/stop-refusal-error';
import type { Principal } from '../platform/caller/types';
import { buildNotFoundError } from '../platform/errors/build-not-found-error';
import type { Access, AdmittedCall } from '../services/access/types';
import type { RouterDeps } from './create-router';
import { toInternalError } from './to-internal-error';
import { toORPCError } from './to-orpc-error';

export interface RpcContext {
  readonly principal: Principal;
  readonly ends: AbortSignal | null;
}

export type RpcImplementer = ReturnType<typeof createImplementer>;

interface ImplementerDeps {
  readonly access: Pick<Access, 'buildCaller' | 'requireLive' | 'runCall' | 'toCallerError'>;
  readonly now: () => number;
}

export function createImplementer(deps: ImplementerDeps, registry?: ProcedureRegistry) {
  return implement(legacyCallerContract)
    .$context<RpcContext>()
    .use(createAccessMiddleware(deps, registry));
}

const ErrorMapSchema = z.record(z.string(), z.object({ data: z.unknown().optional() }));

function createAccessMiddleware(
  deps: ImplementerDeps,
  registry: ProcedureRegistry | undefined,
  part?: PairedProcedure,
): Middleware<RpcContext, AdmittedCall, unknown, unknown, ErrorMap> {
  return async (options, input) => {
    const procedure = part?.path ?? options.path.join('.');
    const meta = options.procedure['~orpc'].meta;
    const viewer = { principal: options.context.principal, nowMs: deps.now() };
    const toApiError = (error: unknown) => toORPCError(deps.access.toCallerError(error, viewer));

    const resolveError = async (error: unknown) => {
      if (!(error instanceof StopRefusalError)) {
        return toApiError(error);
      }

      invariant(registry, 'A stop refusal needs registered handlers.');

      const live = await toSettledResult(deps.access.requireLive(viewer.principal));

      if (live.status === 'rejected') {
        return toApiError(live.reason);
      }

      const shown = await resolveRefusal(error.refusal, {
        path: procedure,
        errors: ErrorMapSchema.parse(options.procedure['~orpc'].errorMap),
        refusals: registry.refusals,
        caller: deps.access.buildCaller({
          principal: live.value.principal,
          ended: options.context.ends ?? new AbortController().signal,
        }),
      });

      return toORPCError(shown);
    };

    const onClaimedImp = part?.declaration.rules.onClaimedImp ?? pickClaimRule(meta);
    const isInputParsed = part !== undefined;
    const isMoveShown = !isInputParsed && onClaimedImp === 'refused';

    try {
      const result = await deps.access.runCall(
        { ...viewer, procedure, meta, input, onClaimedImp, isMoveShown, isInputParsed },
        (admitted) => options.next({ context: admitted }),
      );

      return withStreamErrors(result, toApiError);
    } catch (error) {
      throw await resolveError(error);
    }
  };
}

function pickClaimRule(meta: Readonly<ProcedureMeta>): 'answers' | 'refused' {
  const access = meta.access;

  return access !== undefined && access.on !== 'none' && access.scope === 'read'
    ? 'answers'
    : 'refused';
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

interface CallContext extends AdmittedCall, RpcContext {
  readonly principal: Principal;
}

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
    caller: deps.access.buildCaller({ principal: context.principal, ended }),
    holder: context.principal.id.sub,
    signal:
      rules.whenCallerLeaves === 'ends' && call.signal
        ? AbortSignal.any([ended, call.signal])
        : ended,
    answer: (begun, show) => answerChange({ clock: deps.clock, waitSeconds }, begun, show),
    showImp: async (id) => {
      const live = await context.requireLive();

      const seen = await deps.access.requireCall({
        ...live,
        procedure: 'imps.get',
        onClaimedImp: 'answers',
        meta: { access: { on: 'imp', scope: 'read', fields: ['name'] } },
        input: { name: id },
      });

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

  return deps.access.buildCall(
    {
      procedure: procedure.path,
      meta: { access: rules.access },
      principal: context.principal,
      input,
      resolved: context.imps,
      requireLive: context.requireLive,
      recordImp: (imp) => {
        context.auditDetail.imp = imp;
      },
      recordDetail: (detail) => {
        context.auditDetail.value = detail;
      },
    },
    common,
  );
}

type Contract = ProcedureContract<Schema<unknown, unknown>, Schema<unknown, unknown>, ErrorMap>;

interface ProcedureDeps extends ImplementerDeps {
  readonly access: ImplementerDeps['access'] & Pick<Access, 'buildCall' | 'requireCall'>;
  readonly clock: RouterDeps['clock'];
  readonly imps: Pick<RouterDeps['imps'], 'readImp'>;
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
        .entry.handler(async (options) => {
          const context =
            procedure.declaration.rules.whenCallerLeaves === 'ends'
              ? options.context
              : { ...options.context, signal: new AbortController().signal };

          try {
            return await runPartProcedure(binding, options.input, context);
          } catch (error) {
            throw toORPCError(error);
          }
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
