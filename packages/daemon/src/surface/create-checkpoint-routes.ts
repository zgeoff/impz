import { isHostManager } from '../platform/principal/is-host-manager';
import type { Principal } from '../platform/principal/types';
import type { CallerImps } from './build-caller-imps';
import type { RpcImplementer } from './create-implementer';
import type { RouterDeps } from './create-router';
import { requireResolvedTarget } from './require-resolved-imp';

export function createCheckpointRoutes(os: RpcImplementer, deps: RouterDeps, views: CallerImps) {
  return {
    create: os.checkpoints.create.handler((context) =>
      deps.checkpoints.createCheckpoint(
        requireResolvedTarget(context.context.imps, 'name', context.input.name),
        context.input.label,
      ),
    ),
    list: os.checkpoints.list.handler((context) =>
      deps.checkpoints.listCheckpoints(
        requireResolvedTarget(context.context.imps, 'name', context.input.name),
      ),
    ),
    restore: os.checkpoints.restore.handler((context) =>
      views.readCallerImp(
        context.context,
        deps.checkpoints.restoreCheckpoint(
          requireResolvedTarget(context.context.imps, 'name', context.input.name),
          context.input.checkpoint,
        ),
      ),
    ),
    pin: os.checkpoints.pin.handler(async (context) => {
      await deps.checkpoints.pinCheckpoint(
        requireResolvedTarget(context.context.imps, 'name', context.input.name),
        context.input.checkpoint,
        toPinSubject(context.context.principal),
      );

      return {};
    }),
    unpin: os.checkpoints.unpin.handler(async (context) => {
      await deps.checkpoints.unpinCheckpoint(
        requireResolvedTarget(context.context.imps, 'name', context.input.name),
        context.input.checkpoint,
        {
          subject: toPinSubject(context.context.principal),
          isScoped: !isHostManager(context.context.principal, context.context.nowMs),
        },
      );

      return {};
    }),
    listDetails: os.checkpoints.listDetails.handler((context) =>
      deps.checkpoints.listCheckpointDetails(
        requireResolvedTarget(context.context.imps, 'name', context.input.name),
      ),
    ),
    listKept: os.checkpoints.listKept.handler(() => deps.checkpoints.listKeptCheckpoints()),
    unpinKept: os.checkpoints.unpinKept.handler(async (context) => {
      await deps.checkpoints.unpinKeptCheckpoint(context.input.checkpoint);

      return {};
    }),
    delete: os.checkpoints.delete.handler(async (context) => {
      await deps.checkpoints.removeCheckpoint(
        requireResolvedTarget(context.context.imps, 'name', context.input.name),
        context.input.checkpoint,
      );

      return {};
    }),
  };
}

function toPinSubject(principal: Readonly<Principal>): string {
  return `${principal.kind}:${principal.display}`;
}
