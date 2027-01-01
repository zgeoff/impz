import type { RequestFacts } from '../../api/types';
import type { AuthAnswer, WayIn } from './auth/types';

export async function readCaller(
  request: RequestFacts,
  waysIn: readonly WayIn[],
): Promise<AuthAnswer> {
  if (request.inProcess !== null) {
    return { kind: 'principal', principal: request.inProcess.principal };
  }

  for (const way of waysIn) {
    if (!way.on.includes(request.listener)) {
      continue;
    }

    const answer = await way.authenticate(request);

    if (answer.kind !== 'absent') {
      return answer;
    }
  }

  return { kind: 'absent' };
}
