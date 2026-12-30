export interface PullResult {
  readonly exitCode: number;
  readonly stderr: string;
}

export type PullStep =
  | { readonly kind: 'done' }
  | { readonly kind: 'fail'; readonly reason: string }
  | { readonly kind: 'wait'; readonly delayMs: number; readonly reason: string };

export interface PullPolicy {
  readonly attempts: number;
  readonly firstDelayMs: number;
}

// ghcr.io once answered a pull of a pinned digest it holds with "manifest unknown". A status code
// counts only after a status word and before a space, a comma or the line's end, so a number in
// an image reference reads as none.
const TRANSIENT_REGISTRY_FAILURE =
  /manifest unknown|toomanyrequests|too many requests|(?:status|code|http)[^\n]*[ :](?:429|5\d\d)(?:[ ,]|$)|i\/o timeout|TLS handshake timeout|connection reset by peer|unexpected EOF/imu;

// What to do after one `docker pull`: stop, give up, or wait and pull again. `attempt` counts from
// 1, and each wait doubles the one before.
export function pickPullStep(result: PullResult, attempt: number, policy: PullPolicy): PullStep {
  if (result.exitCode === 0) {
    return { kind: 'done' };
  }

  const reason = result.stderr.trim();

  if (!TRANSIENT_REGISTRY_FAILURE.test(reason)) {
    return { kind: 'fail', reason };
  }

  if (attempt >= policy.attempts) {
    return {
      kind: 'fail',
      reason: `still failed after ${String(policy.attempts)} attempts: ${reason}`,
    };
  }

  return { kind: 'wait', delayMs: policy.firstDelayMs * 2 ** (attempt - 1), reason };
}
