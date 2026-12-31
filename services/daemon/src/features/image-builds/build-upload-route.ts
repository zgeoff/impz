import { BUILD_CONTEXT_PATH, BuildContextQuerySchema } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import type { Caller, HttpRoute } from '../../api/types';
import { buildRefused, isRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';
import type { BuildUploads } from './create-build-uploads';
import type { ImageBuildDeps } from './types';

type UploadRouteDeps = Pick<
  ImageBuildDeps,
  'checkHost' | 'formatRefusal' | 'recordBuild' | 'nowMs' | 'log'
>;

// A context is sent as a request's body, which no procedure takes.
export function buildUploadRoute(
  deps: Readonly<UploadRouteDeps>,
  uploads: Pick<BuildUploads, 'addUpload'>,
): Extract<HttpRoute, { readonly requiresCaller: true }> {
  const addUpload = async (request: Request, caller: Readonly<Caller>) => {
    const refused = await deps.checkHost(caller);

    if (refused !== null) {
      return refused;
    }

    const query = BuildContextQuerySchema.safeParse(
      Object.fromEntries(new URL(request.url).searchParams),
    );

    return query.success
      ? uploads.addUpload(request, query.data, caller.principal)
      : buildRefused('BAD_REQUEST', query.error.issues.map((issue) => issue.message).join('; '));
  };

  const respond = async (request: Request, caller: Readonly<Caller>): Promise<Response> => {
    if (request.method !== 'POST') {
      return new Response('send the build context with POST', {
        status: 405,
        headers: { allow: 'POST' },
      });
    }

    const startedAtMs = deps.nowMs();

    const sendRefusal = (refused: Refused, failure: unknown): Response => {
      deps.recordBuild({ caller: caller.principal, imageName: null, startedAtMs }, failure);

      return deps.formatRefusal(refused);
    };

    try {
      const added = await addUpload(request, caller);

      return isRefused(added) ? sendRefusal(added, added) : Response.json(added, { status: 201 });
    } catch (error) {
      const message = getErrorMessage(error);

      if (!request.signal.aborted) {
        deps.log.error('build context upload failed: {error}', { error: message });
      }

      return sendRefusal(buildRefused('INTERNAL_SERVER_ERROR', message), error);
    }
  };

  return {
    path: BUILD_CONTEXT_PATH,
    on: ['api'],
    answersWithin: { hours: 24 },
    takesCookies: true,
    requiresCaller: true,
    handle: respond,
  };
}
