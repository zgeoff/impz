import { ImpSchema } from '@impz/api';
import { wrapAsyncIteratorPreservingEventMeta } from '@orpc/client';
import { ORPCError, Procedure, implement, walkProcedureContractsSync } from '@orpc/server';
import type { ErrorMap, Middleware, ProcedureContract, Router, Schema } from '@orpc/server';
import { isRecord, toSettledResult, toTagged } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import * as z from 'zod';
import { buildNotFoundError } from '../core/errors/build-not-found-error';
import { StopRefusalError } from '../core/life/stop/stop-refusal-error';
import { isRefused } from '../core/tables/refused';
import type { Refused } from '../core/tables/refused';
import type { ImpID } from '../core/tables/types';
import type { Access, AdmittedCall } from '../services/access/types';
import { answerChange } from './answer-change';
import type { RouterDeps } from './create-router';
import { resolveRefusal } from './resolve-refusal';
import { runPartProcedure } from './run-part-procedure';
import { toInternalError } from './to-internal-error';
import { toORPCError } from './to-orpc-error';
import { toRefusalError } from './to-refusal-error';
import type {
  AnyCall,
  ApiPart,
  OpenCall,
  PairedProcedure,
  PartCaller,
  Principal,
  ProcedureRegistry,
} from './types';

export interface RpcContext {
  readonly principal: Principal;
  readonly ends: AbortSignal | null;
}

interface ImplementerDeps {
  readonly access: Pick<Access, 'buildCall' | 'buildCaller' | 'readCall' | 'readLive' | 'runCall'>;
  readonly toCallerError: RouterDeps['toCallerError'];
  readonly showRefusal: RouterDeps['showRefusal'];
  readonly clock: RouterDeps['clock'];
  readonly now: () => number;
  readonly logFailure: (failure: unknown) => void;
}

type Contract = ProcedureContract<Schema<unknown, unknown>, Schema<unknown, unknown>, ErrorMap>;

interface BindingOptions {
  readonly deps: ImplementerDeps;

  // undefined when the registry leaves out the part that builds the views
  readonly showImp: ApiPart['showImp'];
}

export function createImplementer(
  registry: ProcedureRegistry,
  contract: Parameters<typeof walkProcedureContractsSync>[0],
  bindings: BindingOptions,
) {
  const deps = bindings.deps;
  const router: Record<string, Router<RpcContext>> = {};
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

    const binding = {
      procedure,
      errors: metadata.errorMap,
      refusals: registry.refusals,
      showRefusal: makeShowRefusal(deps),
    };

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
            bindings.showImp,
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

function makeShowRefusal(deps: Pick<ImplementerDeps, 'now' | 'showRefusal'>) {
  return (refused: Refused, caller: PartCaller) =>
    deps.showRefusal(refused, { principal: caller.principal, nowMs: deps.now() });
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

const ErrorMapSchema = z.record(z.string(), z.object({ data: z.unknown().optional() }));

function createAccessMiddleware(
  deps: ImplementerDeps,
  registry: ProcedureRegistry,
  part: PairedProcedure,
): Middleware<RpcContext, AdmittedCall, unknown, unknown, ErrorMap> {
  return async (options, input) => {
    const procedure = part.path;
    const meta = options.procedure['~orpc'].meta;
    const viewer = { principal: options.context.principal, nowMs: deps.now() };
    const toApiError = (error: unknown) => toORPCError(deps.toCallerError(error, viewer));

    const resolveError = async (error: unknown) => {
      if (!(error instanceof StopRefusalError)) {
        return toApiError(error);
      }

      const live = await toSettledResult(deps.access.readLive(viewer.principal));

      if (live.status === 'rejected') {
        return toApiError(live.reason);
      }

      if (isRefused(live.value)) {
        return toApiError(toRefusalError(live.value));
      }

      const shown = await resolveRefusal(error.refusal, {
        path: procedure,
        errors: ErrorMapSchema.parse(options.procedure['~orpc'].errorMap),
        refusals: registry.refusals,
        showRefusal: makeShowRefusal(deps),
        caller: deps.access.buildCaller({
          principal: live.value.principal,
          ended: options.context.ends ?? new AbortController().signal,
        }),
      });

      return toORPCError(shown);
    };

    const onClaimedImp = part.declaration.rules.onClaimedImp;

    const answer = await toSettledResult(
      deps.access.runCall({ ...viewer, procedure, meta, input, onClaimedImp }, (admitted) =>
        options.next({ context: admitted }),
      ),
    );

    if (answer.status === 'rejected') {
      throw await resolveError(answer.reason);
    }

    if (isRefused(answer.value)) {
      throw toApiError(toRefusalError(answer.value));
    }

    return withStreamErrors(answer.value, toApiError);
  };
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
  deps: ImplementerDeps,
  call: ProcedureRequest,
  readView: ApiPart['showImp'],
) {
  const context = call.context;
  const input = call.input;
  const procedure = call.procedure;
  const rules = procedure.declaration.rules;
  const ended = context.ends ?? new AbortController().signal;

  const waitSeconds =
    isRecord(input) && typeof input['waitSeconds'] === 'number' ? input['waitSeconds'] : 0;

  const toApiError = (error: unknown) =>
    toORPCError(deps.toCallerError(error, { principal: context.principal, nowMs: deps.now() }));

  const answerOptions = {
    clock: deps.clock,
    calledAtMs: deps.clock.now(),
    waitSeconds,
    showFailure: (error: unknown) => {
      const shown = toInternalError(toApiError(error));

      return { code: shown.code, message: shown.message };
    },
    logFailure: (error: unknown) => {
      const failure = toApiError(error);

      // an expected failure, which the caller reads in the operation
      if (!(failure instanceof ORPCError)) {
        deps.logFailure(failure);
      }
    },
  };

  const common: AnyCall = {
    caller: deps.access.buildCaller({ principal: context.principal, ended }),
    holder: context.principal.id.sub,
    signal:
      rules.whenCallerLeaves === 'ends' && call.signal
        ? AbortSignal.any([ended, call.signal])
        : ended,
    answer: (begun, show) => answerChange(answerOptions, begun, show),
    showImp: async (id) => {
      invariant(readView, 'No part shows an imp.');

      const live = await context.readLive();

      if (isRefused(live)) {
        throw toRefusalError(live);
      }

      const seen = await deps.access.readCall({
        ...live,
        procedure: 'imps.get',
        onClaimedImp: 'answers',
        meta: { access: { on: 'imp', scope: 'read', fields: ['name'] } },
        input: { name: id },
      });

      if (isRefused(seen)) {
        throw toRefusalError(seen);
      }

      const imp = seen['name'];

      if (imp === undefined || imp.id !== id) {
        throw buildNotFoundError('imp', id);
      }

      const view = await readView(
        { id: toTagged<ImpID>(imp.id), name: imp.name, project: imp.project },
        {
          caller: deps.access.buildCaller({ principal: live.principal, ended }),
          nowMs: live.nowMs,
        },
      );

      if (isRefused(view)) {
        throw view.code === 'NOT_FOUND' ? buildNotFoundError('imp', id) : toRefusalError(view);
      }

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
      readLive: context.readLive,
      toError: toRefusalError,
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
