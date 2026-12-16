import type { ImpRecord } from '../../../platform/db/list-imps';
import type { ImpContext } from '../imp-context';

type SessionSources = Pick<ImpContext, 'sessions' | 'sleepMemory'>;

export async function readSeenSessions(context: SessionSources, imp: Readonly<ImpRecord>) {
  if (imp.state === 'running') {
    return context.sessions.read(imp.id);
  }

  if (imp.state === 'sleeping') {
    const meta = await context.sleepMemory.readMeta(imp.id);

    return meta?.sessions;
  }

  return [];
}

export async function countSessions(
  context: SessionSources,
  imp: Readonly<ImpRecord>,
): Promise<number | undefined> {
  const sessions = await readSeenSessions(context, imp);

  return sessions?.length;
}
