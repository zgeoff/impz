import { checkHealthReady, readImpdPid, runChecked } from './instance';
import type { DevInstance } from './instance';
import { waitFor } from './wait-for';

interface KillImpdDeps {
  readonly readPid: typeof readImpdPid;
  readonly runKill: (target: DevInstance, pid: string) => Promise<unknown>;
  readonly checkReady: typeof checkHealthReady;
}

const REAL_DEPS: KillImpdDeps = {
  readPid: readImpdPid,
  runKill: (target, pid) =>
    runChecked([target.containerCLI, 'exec', target.container, 'kill', '-9', pid]),
  checkReady: checkHealthReady,
};

// Kills the impd of a dev instance as a crash does, and waits until the entrypoint's new impd is
// ready. A test that runs a move on two hosts kills one of them mid-move.
export async function killImpd(
  target: DevInstance,
  deps: Readonly<KillImpdDeps> = REAL_DEPS,
): Promise<void> {
  const oldPid = await deps.readPid(target);

  if (oldPid === null) {
    throw new Error(`no impd runs in ${target.container}`);
  }

  await deps.runKill(target, oldPid);

  await waitFor(`a new impd in ${target.container}`, async () => {
    const pid = await deps.readPid(target);

    if (pid === null || pid === oldPid) {
      throw new Error(`impd pid ${String(pid)}, was ${oldPid}`);
    }

    const isReady = await deps.checkReady(target);

    if (!isReady) {
      throw new Error('impd is not ready');
    }
  });
}
