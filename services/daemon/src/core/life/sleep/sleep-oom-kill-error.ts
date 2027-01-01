// A sleep that failed after its VM stopped, because the memory limit of the imp's cgroup killed
// firecracker while it wrote the snapshot.
export class SleepOomKillError extends Error {
  override name = 'SleepOomKillError';
}
