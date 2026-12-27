import { PROCEDURE_LIMITS } from '@impz/api';

const LONG_RPC_PATHS = new Set(
  [...PROCEDURE_LIMITS].flatMap(([path, limits]) =>
    limits.liftsIdle ? [`/rpc/${path.replaceAll('.', '/')}`] : [],
  ),
);

export function isLongRpcPath(pathname: string): boolean {
  return LONG_RPC_PATHS.has(pathname);
}
