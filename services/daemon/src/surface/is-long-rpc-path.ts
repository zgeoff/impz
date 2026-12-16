// The calls that answer only when a move ends, which waits silently for longer than the API's idle
// timeout allows
const LONG_RPC_PATHS: ReadonlySet<string> = new Set(['/rpc/moves/send']);

export function isLongRpcPath(pathname: string): boolean {
  return LONG_RPC_PATHS.has(pathname);
}
