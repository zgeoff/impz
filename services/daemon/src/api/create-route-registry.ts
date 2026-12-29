import { BUILD_CONTEXT_PATH, MCP_PATH } from '@impz/api';
import { DEFAULT_PATHS } from '@zgeoff/mcp-auth';
import invariant from 'tiny-invariant';
import type { ApiPart, RequestFacts, Route } from './types';

type Listener = RequestFacts['listener'];

interface Entry {
  readonly owner: string;
  readonly path: string;
  readonly route: Route | null;
}

const API_PATHS = [
  '/',
  '/health',
  '/ui/',
  '/ui/*',
  '/rpc*',
  MCP_PATH,
  BUILD_CONTEXT_PATH,
  '/move/:step',
  '/move/send/:call',
  '/move/set/index',
  '/move/set/blob/:hex',
];

const PUBLIC_PATHS = [
  ...Object.values(DEFAULT_PATHS.browser),
  ...Object.values(DEFAULT_PATHS.machine),
];

export function createRouteRegistry(parts: readonly ApiPart[]) {
  const entries: Record<Listener, Entry[]> = { api: [], public: [] };

  for (const path of API_PATHS) {
    entries.api.push({ path, owner: 'legacy API', route: null });
  }

  for (const path of PUBLIC_PATHS) {
    entries.public.push({ path, owner: 'public OAuth', route: null });
  }

  for (const part of parts) {
    for (const route of part.routes ?? []) {
      const path = route.path;

      invariant(isValidPath(path), `Invalid route ${path} from ${part.name}`);
      invariant(route.on.length > 0, `Missing listener for ${path} from ${part.name}`);

      invariant(
        ('handle' in route &&
          !('accept' in route) &&
          !('upgrade' in route) &&
          typeof route.handle === 'function') ||
          ('accept' in route &&
            !('handle' in route) &&
            !('upgrade' in route) &&
            typeof route.accept === 'function') ||
          ('upgrade' in route &&
            !('handle' in route) &&
            !('accept' in route) &&
            typeof route.upgrade === 'function'),
        `Expected HTTP or socket for ${path}`,
      );

      const duration =
        'hours' in route.answersWithin ? route.answersWithin.hours : route.answersWithin.seconds;

      invariant(Number.isSafeInteger(duration) && duration > 0, `Bad route limit for ${path}`);

      for (const listener of route.on) {
        invariant(
          (!('upgrade' in route) && (!('accept' in route) || route.requiresCaller !== true)) ||
            listener === 'api',
          `Only the API listener authenticates upgrades for ${path}`,
        );

        const origin = entries[listener].find((entry) => hasOverlap(entry.path, path));

        invariant(
          !origin,
          `${listener}: ${part.name} ${path} overlaps ${origin?.owner} ${origin?.path}`,
        );

        entries[listener].push({ owner: part.name, path, route });
      }
    }
  }

  return {
    list: (listener: Listener) => entries[listener].flatMap((entry) => entry.route ?? []),
    find: (listener: Listener, path: string) =>
      entries[listener].find((entry) => entry.route !== null && isMatch(entry.path, path))?.route ??
      null,
  };
}

function isValidPath(path: string): boolean {
  return (
    path === '/' ||
    (/^\/(?:[a-zA-Z0-9._~-]+|:[a-zA-Z][a-zA-Z0-9_]*)(?:\/(?:[a-zA-Z0-9._~-]+|:[a-zA-Z][a-zA-Z0-9_]*))*(?:\/\*|\/)?$/u.test(
      path,
    ) &&
      new URL(path, 'http://route.invalid').pathname === path)
  );
}

function hasOverlap(left: string, right: string): boolean {
  if (left === '/rpc*') {
    return right.startsWith('/rpc') || right.startsWith('/:');
  }

  const first = segments(left);
  const second = segments(right);

  for (const [index, item] of first.entries()) {
    const other = second[index];

    if (item === '*' || other === '*') {
      return true;
    }

    if (other === undefined) {
      return false;
    }

    if (item !== other && !item.startsWith(':') && !other.startsWith(':')) {
      return false;
    }
  }

  return first.length === second.length || second[first.length] === '*';
}

function segments(path: string): string[] {
  if (path === '/') {
    return [];
  }

  return path.replace(/\/$/u, '').slice(1).split('/');
}

function isMatch(pattern: string, path: string): boolean {
  const expected = segments(pattern);
  const actual = segments(path);

  for (const [index, item] of expected.entries()) {
    const segment = actual[index];

    if (item === '*') {
      return path.startsWith('/') && path.split('/').length > index + 1;
    }

    if (
      segment === undefined ||
      segment.length === 0 ||
      (!item.startsWith(':') && item !== segment)
    ) {
      return false;
    }
  }

  return expected.length === actual.length;
}
