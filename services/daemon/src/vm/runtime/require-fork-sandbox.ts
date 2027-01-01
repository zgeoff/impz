import type { WakePlan } from '../../core/drivers/vm/types';

// A fork's memory opens the source's disk unless a jail's placeholder hides it. The load passes the
// jail uid of the VM's group record, never the setting, which a restart can change under a launched
// VM. Returns the jail it checked.
export function requireForkSandbox<Jail>(
  params: Pick<WakePlan, 'fork' | 'impId'>,
  jail: Jail | null | undefined,
  netns: string | null,
): Jail | null {
  const isJailed = jail !== null && jail !== undefined;

  if (params.fork !== null && (!isJailed || netns === null)) {
    const missing = isJailed ? 'no namespace' : 'no jail';

    throw new Error(
      `the memory of a fork restores only in a jail and a namespace, and imp ${params.impId} has ${missing}`,
    );
  }

  return jail ?? null;
}
