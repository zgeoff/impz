import type { RpcImplementer } from './create-implementer';
import type { RouterDeps } from './create-router';
import { requireWriteTarget } from './require-resolved-imp';

export function createFileRoutes(os: RpcImplementer, deps: RouterDeps) {
  return {
    write: os.files.write.handler((context) =>
      deps.imps.writeFile(
        requireWriteTarget(context.context, 'name', context.input.name),
        context.input.path,
        context.input.content,
      ),
    ),
    remove: os.files.remove.handler((context) =>
      deps.imps.removeFile(
        requireWriteTarget(context.context, 'name', context.input.name),
        context.input.path,
      ),
    ),
  };
}
