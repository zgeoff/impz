import { isHostManager } from '../platform/principal/is-host-manager';
import type { CallerImps } from './build-caller-imps';
import type { RpcContext, RpcImplementer } from './create-implementer';
import type { RouterDeps } from './create-router';

export function createCheckpointRoutes(os: RpcImplementer, deps: RouterDeps, views: CallerImps) {
  return {
    create: os.checkpoints.create.handler((context) =>
      deps.checkpoints.createCheckpoint(context.input.name, context.input.label),
    ),
    list: os.checkpoints.list.handler((context) =>
      deps.checkpoints.listCheckpoints(context.input.name),
    ),
    restore: os.checkpoints.restore.handler((context) =>
      views.readCallerImp(
        context.context,
        deps.checkpoints.restoreCheckpoint(context.input.name, context.input.checkpoint),
      ),
    ),
    pin: os.checkpoints.pin.handler(async (context) => {
      await deps.checkpoints.pinCheckpoint(
        context.input.name,
        context.input.checkpoint,
        toPinSubject(context.context.caller),
      );

      return {};
    }),
    unpin: os.checkpoints.unpin.handler(async (context) => {
      await deps.checkpoints.unpinCheckpoint(context.input.name, context.input.checkpoint, {
        subject: toPinSubject(context.context.caller),
        isScoped: !isHostManager(context.context.principal, context.context.nowMs),
      });

      return {};
    }),
    listDetails: os.checkpoints.listDetails.handler((context) =>
      deps.checkpoints.listCheckpointDetails(context.input.name),
    ),
    listKept: os.checkpoints.listKept.handler(() => deps.checkpoints.listKeptCheckpoints()),
    unpinKept: os.checkpoints.unpinKept.handler(async (context) => {
      await deps.checkpoints.unpinKeptCheckpoint(context.input.checkpoint);

      return {};
    }),
    delete: os.checkpoints.delete.handler(async (context) => {
      await deps.checkpoints.removeCheckpoint(context.input.name, context.input.checkpoint);

      return {};
    }),
  };
}

function toPinSubject(caller: Readonly<RpcContext['caller']>): string {
  return `${caller.kind}:${caller.name}`;
}
