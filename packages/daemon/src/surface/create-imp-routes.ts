import { requireLeaseHolder } from '../identity/auth/require-lease-holder';
import type { ImpRecord } from '../platform/db/list-imps';
import { findForkAuthority } from '../platform/principal/find-fork-authority';
import { toImpOwner } from '../platform/principal/to-imp-owner';
import type { CallerImps } from './build-caller-imps';
import type { RpcImplementer } from './create-implementer';
import type { RouterDeps } from './create-router';
import type { ResolvedImps } from './require-call-access';
import { requireNetworkScope } from './require-network-scope';
import { requireResolvedImp } from './require-resolved-imp';
import { requireTemplateSource } from './require-template-source';

type ImpRouteDeps = Pick<
  RouterDeps,
  'broker' | 'checkpoints' | 'egress' | 'images' | 'imps' | 'networks'
> & { readonly exposure: Pick<RouterDeps['exposure'], 'expose' | 'unexpose'> };

export function createImpRoutes(os: RpcImplementer, deps: ImpRouteDeps, views: CallerImps) {
  return {
    create: os.imps.create.handler(async (context) => {
      const principal = context.context.principal;
      const { networks, backup, ...input } = context.input;

      if (networks !== undefined) {
        requireNetworkScope(principal);
      }

      // the check and the create share this record, so an alias that moves between them cannot
      // bypass the check
      const image = await deps.images.resolveImage(input.image);

      await requireTemplateSource(deps, {
        principal,
        nowMs: context.context.nowMs,
        image,
      });

      const networkIds = await deps.networks.resolveNetworkIds(networks ?? []);

      return views.readCallerImp(
        context.context,
        deps.imps.createImp({
          ...input,
          image,
          networkIds,
          isBackedUp: backup,
          owner: toImpOwner(principal),
        }),
      );
    }),
    list: os.imps.list.handler(async (context) => {
      const builders = context.input?.builders === true;

      const imps = await views.listCallerImps(context.context);

      return views.readCallerImps(
        context.context,
        imps.filter((imp) => builders || imp.kind !== 'builder'),
      );
    }),
    get: os.imps.get.handler((context) => {
      const imp = readNamedImp(context);

      return views.readCallerImp(context.context, deps.imps.readImp({ id: imp.id }));
    }),
    destroy: os.imps.destroy.handler(async (context) => {
      const imp = readNamedImp(context);

      await deps.imps.destroyImp({ id: imp.id }, { id: context.input.id });

      return {};
    }),
    start: os.imps.start.handler((context) => {
      const imp = readNamedImp(context);

      return views.readCallerImp(context.context, deps.imps.startImp({ id: imp.id }));
    }),
    stop: os.imps.stop.handler((context) => {
      const imp = readNamedImp(context);

      return views.readCallerImp(
        context.context,
        deps.imps.stopImp({ id: imp.id }, context.input.force ?? false),
      );
    }),
    sleep: os.imps.sleep.handler((context) => {
      const imp = readNamedImp(context);

      return views.readCallerImp(
        context.context,
        deps.imps.sleepImp({ id: imp.id }, context.input.force ?? false),
      );
    }),
    wake: os.imps.wake.handler((context) => {
      const imp = readNamedImp(context);

      return views.readCallerImp(
        context.context,
        deps.imps.wakeImp({ id: imp.id }, context.input.restartError),
      );
    }),
    hold: os.imps.hold.handler((context) => {
      const imp = readNamedImp(context);

      return views.readCallerImp(
        context.context,
        deps.imps.holdImp(
          { id: imp.id },
          context.input.seconds,
          requireLeaseHolder(context.context.principal),
        ),
      );
    }),
    resizeDisk: os.imps.resizeDisk.handler((context) => {
      const imp = readNamedImp(context);

      return views.readCallerImp(
        context.context,
        deps.imps.resizeDisk({ id: imp.id }, context.input.diskMib),
      );
    }),
    update: os.imps.update.handler((context) => {
      const imp = readNamedImp(context);

      return views.readCallerImp(
        context.context,
        deps.imps.updateImp({ id: imp.id }, context.input),
      );
    }),
    url: os.imps.url.handler((context) => {
      const imp = readNamedImp(context);

      return deps.imps.readUrls({ id: imp.id });
    }),
    policy: os.imps.policy.handler((context) => {
      const imp = readNamedImp(context);

      return deps.egress.readPolicy({ id: imp.id });
    }),
    setPolicy: os.imps.setPolicy.handler((context) => {
      const imp = readNamedImp(context);

      return deps.egress.setPolicy({ id: imp.id }, context.input.policy);
    }),

    expose: os.imps.expose.handler((context) => {
      const imp = readNamedImp(context);

      return deps.exposure.expose({ ...context.input, name: { id: imp.id } });
    }),
    unexpose: os.imps.unexpose.handler(async (context) => {
      const imp = readNamedImp(context);

      await deps.exposure.unexpose({ id: imp.id });

      return views.readCallerImp(context.context, deps.imps.readImp({ id: imp.id }));
    }),
    fork: os.imps.fork.handler(async (context) => {
      const source = requireResolvedImp(context.context.imps, 'source', context.input.source);

      const forked = await deps.checkpoints.forkImp({
        ...context.input,
        source: { id: source.id },
        owner: toImpOwner(context.context.principal),
      });

      const copied = await deps.broker.createForkGrants(
        { id: forked.sourceId, name: source.name },
        forked.imp,
        findForkAuthority(context.context.principal),
      );

      return {
        ...(await views.readCallerImp(context.context, forked.imp)),
        grantsNotCopied: copied.notCopied,
        ...(copied.error !== null && { grantsError: copied.error }),
      };
    }),
  };
}

interface NamedCall {
  readonly context: { readonly imps: ResolvedImps };
  readonly input: { readonly name: string };
}

// the imp a call's `name` field resolved to, which the handler acts on by its ID
function readNamedImp(context: Readonly<NamedCall>): ImpRecord {
  return requireResolvedImp(context.context.imps, 'name', context.input.name);
}
