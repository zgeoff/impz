// The calls that answer only when other work moves on, which wait silently for longer than the API's
// idle timeout allows
const LONG_RPC_PATHS: ReadonlySet<string> = new Set(['/rpc/moves/send', '/rpc/operations/wait']);

export function isLongRpcPath(pathname: string): boolean {
  return LONG_RPC_PATHS.has(pathname);
}
