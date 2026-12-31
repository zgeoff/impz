import { formatHostLabel } from '@impz/api';
import { readOperation } from '@impz/durable';
import invariant from 'tiny-invariant';
import { toCreateAnswer } from '../api/to-create-answer';
import { toCreateParams } from '../core/create/to-create-params';
import { toVisibleCreate } from '../core/create/to-visible-create';
import { parseOperationPrincipal } from '../platform/caller/parse-operation-principal';
import { toImpOwner } from '../platform/caller/to-imp-owner';
import { readImpById } from '../platform/db/list-imps';
import type { ImpTarget } from '../platform/db/read-imp-by-target';
import { toImpAttributes } from '../platform/db/to-imp-attributes';
import { buildRetryConflictError } from '../platform/errors/build-retry-conflict-error';
import type { ResolvedImps } from '../services/access/types';
import type { ForkGrantsReport } from '../services/secrets-and-grants/grants/types';
import type { CallerImps } from './build-caller-imps';
import type { RpcImplementer } from './create-implementer';
import type { RouterDeps } from './create-router';
import {
  requireResolvedImp,
  requireResolvedTarget,
  requireWriteTarget,
} from './require-resolved-imp';

type ImpRouteDeps = Pick<
  RouterDeps,
  | 'access'
  | 'checkpoints'
  | 'creates'
  | 'operations'
  | 'db'
  | 'egress'
  | 'grantCopies'
  | 'images'
  | 'imps'
  | 'networks'
> & {
  readonly exposure: Pick<RouterDeps['exposure'], 'expose' | 'unexpose' | 'writeRecords'>;
};

export function createImpRoutes(os: RpcImplementer, deps: ImpRouteDeps, views: CallerImps) {
  return {
    create: os.imps.create.handler(async (context) => {
      const principal = context.context.principal;
      const { retryKey, ...params } = context.input;
      const { networks, backup, ...input } = params;

      if (networks !== undefined) {
        deps.access.requireNetworkScope(principal);
      }

      const started = await deps.creates.startCreate({
        params: toCreateParams(params),
        principal: principal.id,
        retryKey: retryKey ?? null,
        readInput: async () => {
          // the check and the create share this record, so an alias that moves between them cannot
          // bypass the check
          const image = await deps.images.resolveCallerImage(input.image);

          await deps.access.requireTemplateSource(deps.db, {
            principal,
            nowMs: context.context.nowMs,
            image,
          });

          await deps.images.requireImageFiles(image);

          const networkIds = await deps.networks.resolveNetworkIds(networks ?? []);

          return {
            ...input,
            image,
            networkIds,
            isBackedUp: backup,
            owner: toImpOwner(principal),
            caller: principal,
            checkSources: async (queries, live) => {
              if (networks !== undefined) {
                deps.access.requireNetworkScope(live.principal);
              }

              await deps.access.requireTemplateSource(queries, { ...live, image });
            },
          };
        },
      });

      const operation = await readOperation(deps.db, started.operationId);

      invariant(
        operation !== null,
        `operation ${started.operationId} went as soon as it was queued`,
      );

      // a retry may come after the caller lost its access, so its imp is read after this check
      const live = started.isRetry ? await context.context.requireLive() : null;

      const made =
        operation.targetId === null ? undefined : await readImpById(deps.db, operation.targetId);

      if (live !== null) {
        const sight = {
          imp: made === undefined ? null : toImpAttributes(made),
          startedBy: parseOperationPrincipal(operation.principal),
        };

        // the imp may have moved to where the caller cannot see it
        if (!deps.access.isOperationVisible(live, sight)) {
          throw buildRetryConflictError(retryKey ?? '');
        }
      }

      context.context.auditDetail.imp = made ?? null;

      return toCreateAnswer({
        operation,
        visible: toVisibleCreate(operation),
        parked: deps.operations.readParked(operation.id),
      });
    }),
    list: os.imps.list.handler(async (context) => {
      const builders = context.input?.builders === true;

      const imps = await views.listCallerImps(context.context, builders);

      return views.readCallerImps(context.context, imps);
    }),
    get: os.imps.get.handler((context) => {
      const target = readNamedTarget(context);

      return views.readCallerImp(context.context, deps.imps.readImp(target), context.input.name);
    }),
    remove: os.imps.remove.handler(async (context) => {
      const target = readWriteTarget(context);
      const row = context.context.imps['name'];

      await deps.imps.destroyImp(target, {
        id: context.input.id,
        ...(row?.kind === 'builder' && { builder: row }),
      });

      return {};
    }),
    start: os.imps.start.handler((context) => {
      const target = readWriteTarget(context);

      return views.readCallerImp(context.context, deps.imps.startImp(target));
    }),
    stop: os.imps.stop.handler((context) => {
      const target = readWriteTarget(context);

      return views.readCallerImp(
        context.context,
        deps.imps.stopImp(target, context.input.force ?? false),
      );
    }),
    sleep: os.imps.sleep.handler((context) => {
      const target = readWriteTarget(context);

      return views.readCallerImp(
        context.context,
        deps.imps.sleepImp(target, context.input.force ?? false),
      );
    }),
    wake: os.imps.wake.handler((context) => {
      const target = readWriteTarget(context);

      return views.readCallerImp(
        context.context,
        deps.imps.wakeImp(target, context.input.restartError),
      );
    }),
    resizeDisk: os.imps.resizeDisk.handler((context) => {
      const target = readWriteTarget(context);

      return views.readCallerImp(
        context.context,
        deps.imps.resizeDisk(target, context.input.diskMib),
      );
    }),
    update: os.imps.update.handler(async (context) => {
      const imp = requireResolvedImp(context.context.imps, 'name', context.input.name);

      const { warning: cpuWarning, ...updated } = await deps.imps.updateImp(
        { kind: 'resolved', imp, reference: context.input.name, caller: context.context.principal },
        context.input,
      );

      const hostLabel = formatHostLabel({ project: updated.project ?? null, name: updated.name });

      const dnsWarning =
        updated.public !== undefined && hostLabel !== formatHostLabel(imp)
          ? await deps.exposure.writeRecords(hostLabel)
          : null;

      const warnings = [cpuWarning, dnsWarning ?? undefined].filter(
        (warning) => warning !== undefined,
      );

      return {
        ...(await views.readCallerImp(context.context, updated)),
        ...(warnings.length > 0 && { warning: warnings.join(' ') }),
      };
    }),
    url: os.imps.url.handler((context) => {
      const target = readNamedTarget(context);

      return deps.imps.readUrls(target);
    }),
    policy: os.imps.policy.handler((context) => {
      const target = readNamedTarget(context);

      return deps.egress.readPolicy(target);
    }),
    setPolicy: os.imps.setPolicy.handler((context) => {
      const target = readWriteTarget(context);

      return deps.egress.setPolicy(target, context.input.policy);
    }),

    expose: os.imps.expose.handler((context) => {
      const target = readWriteTarget(context);

      return deps.exposure.expose({ ...context.input, name: target });
    }),
    unexpose: os.imps.unexpose.handler(async (context) => {
      const target = readWriteTarget(context);

      await deps.exposure.unexpose(target);

      return views.readCallerImp(context.context, deps.imps.readImp(target));
    }),
    fork: os.imps.fork.handler(async (context) => {
      const source = requireResolvedImp(context.context.imps, 'source', context.input.source);
      const principal = context.context.principal;
      const grants: { report?: ForkGrantsReport } = {};

      const forked = await deps.checkpoints.forkImp({
        ...context.input,
        source: {
          kind: 'resolved',
          imp: source,
          reference: context.input.source,
          caller: principal,
        },
        owner: toImpOwner(principal),
        copyGrants: async (trx, from, fork) => {
          // the caller's rights may have shrunk since the call began
          const live = await deps.access.requireLive(principal, trx);

          grants.report = await deps.grantCopies.copyForkGrants(trx, from, fork, (secret) =>
            deps.access.canGiveSecret(live.principal, secret),
          );
        },
      });

      const report = grants.report;

      invariant(report !== undefined, 'the transaction that makes a fork copies its grants');

      return {
        ...(await views.readCallerImp(context.context, forked.imp)),
        grantsNotCopied: report.notCopied,
        ...(report.error !== null && { grantsError: report.error }),
      };
    }),
  };
}

interface NamedCall {
  readonly context: { readonly imps: ResolvedImps };
  readonly input: { readonly name: string };
}

// the imp a call's `name` field resolved to, which the handler acts on by its ID
function readNamedTarget(context: Readonly<NamedCall>): ImpTarget {
  return requireResolvedTarget(context.context.imps, 'name', context.input.name);
}

interface WriteCall {
  readonly context: Parameters<typeof requireWriteTarget>[0];
  readonly input: { readonly name: string };
}

// the imp a writing call's `name` field resolved to, with the caller its write checks
function readWriteTarget(context: Readonly<WriteCall>): ImpTarget {
  return requireWriteTarget(context.context, 'name', context.input.name);
}
