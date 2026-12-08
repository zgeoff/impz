import { SET_READ_PATHS } from '../../imp-ops/artifact-sets/set-read-paths';
import type { SetRoute } from './types';

// A GET of a set's index or of one of its blobs
export function readSetRoute(request: Request): SetRoute | null {
  if (request.method !== 'GET') {
    return null;
  }

  const path = new URL(request.url).pathname;

  if (path === SET_READ_PATHS.index) {
    return { kind: 'index' };
  }

  return path.startsWith(SET_READ_PATHS.blobPrefix)
    ? { kind: 'blob', hex: path.slice(SET_READ_PATHS.blobPrefix.length) }
    : null;
}
