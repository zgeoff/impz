import type { CpuCgroups } from '../../vm/runtime';

export const OOM_KILL_TRIGGER = 'its memory limit killed firecracker';

// A cgroup that a busy rmdir kept still counts an older kill, so a count alone
// does not show a kill since this call.
export function startOomWatch(
  cgroups: Pick<CpuCgroups, 'readOomKills'> | null,
  impId: string,
): () => boolean {
  if (cgroups === null) {
    return () => false;
  }

  const before = cgroups.readOomKills(impId) ?? 0;
  const probeOomKill = (): boolean => (cgroups.readOomKills(impId) ?? 0) > before;

  return probeOomKill;
}
