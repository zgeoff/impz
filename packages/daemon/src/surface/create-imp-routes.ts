import { requireLeaseHolder } from '../identity/auth/require-lease-holder';
import { buildForbiddenError } from '../platform/errors/build-not-found-error';
import { findForkAuthority } from '../platform/principal/find-fork-authority';
import { formatPrincipal } from '../platform/principal/format-principal';
import { hasAllGrant } from '../platform/principal/has-all-grant';
import { toImpOwner } from '../platform/principal/to-imp-owner';
import type { CallerImps } from './build-caller-imps';
import type { RpcImplementer } from './create-implementer';
import type { RouterDeps } from './create-router';
import { requireTemplateSource } from './require-template-source';

export function createImpRoutes(os: RpcImplementer, deps: RouterDeps, views: CallerImps) {
  return {
    create: os.imps.create.handler(async (context) => {
      const principal = context.context.principal;
      const { networks, backup, ...input } = context.input;

      if (networks !== undefined && !hasAllGrant(principal, 'manage')) {
        throw buildForbiddenError(
          `${formatPrincipal(principal)} is limited to some imps, so it cannot put an imp on a network`,
        );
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
    get: os.imps.get.handler((context) =>
      views.readCallerImp(context.context, deps.imps.readImp(context.input.name)),
    ),
    destroy: os.imps.destroy.handler(async (context) => {
      await deps.imps.destroyImp(context.input.name, { id: context.input.id });

      return {};
    }),
    start: os.imps.start.handler((context) =>
      views.readCallerImp(context.context, deps.imps.startImp(context.input.name)),
    ),
    stop: os.imps.stop.handler((context) =>
      views.readCallerImp(
        context.context,
        deps.imps.stopImp(context.input.name, context.input.force ?? false),
      ),
    ),
    sleep: os.imps.sleep.handler((context) =>
      views.readCallerImp(
        context.context,
        deps.imps.sleepImp(context.input.name, context.input.force ?? false),
      ),
    ),
    wake: os.imps.wake.handler((context) =>
      views.readCallerImp(
        context.context,
        deps.imps.wakeImp(context.input.name, context.input.restartError),
      ),
    ),
    hold: os.imps.hold.handler((context) =>
      views.readCallerImp(
        context.context,
        deps.imps.holdImp(
          context.input.name,
          context.input.seconds,
          requireLeaseHolder(context.context.principal),
        ),
      ),
    ),
    resizeDisk: os.imps.resizeDisk.handler((context) =>
      views.readCallerImp(
        context.context,
        deps.imps.resizeDisk(context.input.name, context.input.diskMib),
      ),
    ),
    update: os.imps.update.handler((context) =>
      views.readCallerImp(context.context, deps.imps.updateImp(context.input.name, context.input)),
    ),
    url: os.imps.url.handler((context) => deps.imps.readUrls(context.input.name)),
    policy: os.imps.policy.handler((context) => deps.egress.readPolicy(context.input.name)),
    setPolicy: os.imps.setPolicy.handler((context) =>
      deps.egress.setPolicy(context.input.name, context.input.policy),
    ),

    expose: os.imps.expose.handler((context) => deps.exposure.expose(context.input)),
    unexpose: os.imps.unexpose.handler(async (context) => {
      await deps.exposure.unexpose(context.input.name);

      return views.readCallerImp(context.context, deps.imps.readImp(context.input.name));
    }),
    fork: os.imps.fork.handler(async (context) => {
      const forked = await deps.checkpoints.forkImp({
        ...context.input,
        owner: toImpOwner(context.context.principal),
      });

      const copied = await deps.broker.createForkGrants(
        { id: forked.sourceId, name: context.input.source },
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
