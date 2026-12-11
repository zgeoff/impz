import type { ZfsEntry } from './zfs-commands';

// Why what a receive left under its staging dataset is not one filesystem, the child, with one
// snapshot, `@base`, and nothing else, or null when it is.
export function pickReceivedDatasetRefusal(
  entries: readonly ZfsEntry[],
  staging: string,
  child: string,
): string | null {
  const under = entries.filter(
    (entry) => entry.name.startsWith(`${staging}/`) || entry.name.startsWith(`${staging}@`),
  );

  const datasets = under.filter((entry) => entry.type === 'filesystem').map((entry) => entry.name);
  const snapshots = under.filter((entry) => entry.type === 'snapshot').map((entry) => entry.name);

  if (datasets.length !== 1 || datasets[0] !== child) {
    return `the receive left the datasets [${datasets.join(', ')}], where it makes one, ${child}`;
  }

  if (snapshots.length !== 1 || snapshots[0] !== `${child}@base`) {
    return `the receive left the snapshots [${snapshots.join(', ')}], where it makes one, ${child}@base`;
  }

  return null;
}
