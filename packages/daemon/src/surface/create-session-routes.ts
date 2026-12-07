import type { RpcImplementer } from './create-implementer';
import type { RouterDeps } from './create-router';
import { requireResolvedTarget } from './require-resolved-imp';

export function createSessionRoutes(os: RpcImplementer, deps: RouterDeps) {
  return {
    list: os.sessions.list.handler((context) =>
      deps.imps.listSessions(
        requireResolvedTarget(context.context.imps, 'name', context.input.name),
      ),
    ),
    kill: os.sessions.kill.handler(async (context) => {
      await deps.imps.killSession(
        requireResolvedTarget(context.context.imps, 'name', context.input.name),
        context.input.session,
      );

      return {};
    }),
    logs: os.sessions.logs.handler((context) =>
      deps.imps.listSessionLogs(
        requireResolvedTarget(context.context.imps, 'name', context.input.name),
        context.input.session,
      ),
    ),
    readLog: os.sessions.readLog.handler((context) => {
      const { name, ...request } = context.input;

      return deps.imps.readSessionLog(
        requireResolvedTarget(context.context.imps, 'name', name),
        request,
      );
    }),
    deleteLog: os.sessions.deleteLog.handler(async (context) => {
      const { name, ...logs } = context.input;
      const target = requireResolvedTarget(context.context.imps, 'name', name);

      return { deleted: await deps.imps.removeSessionLogs(target, logs) };
    }),
  };
}
