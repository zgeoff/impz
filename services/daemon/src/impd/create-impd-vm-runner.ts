import { readFileSync } from 'node:fs';
import type { Config } from '../config';
import { createJails } from '../vm/backends/firecracker/create-jails';
import { createVmRunner } from '../vm/backends/firecracker/vm-runner';
import type { ImpdHost } from './create-impd-host';
import type { ImpdDeps } from './impd-deps';

export function createImpdVmRunner(
  config: Config,
  deps: Readonly<ImpdDeps>,
  host: Pick<ImpdHost, 'cgroups' | 'groups'>,
): ReturnType<typeof createVmRunner> {
  const firecrackerBin = Bun.which(config.firecrackerBin) ?? config.firecrackerBin;

  // a VM adopted from a start with the jailer on still needs its jail cleaned up
  const jails = createJails({
    jailerBin: config.jailerBin ?? 'jailer',
    firecrackerBin,
    chrootBase: config.jailDir,
    run: deps.runCommand,
    killCgroup: host.cgroups.kill,
  });

  return createVmRunner(jails, {
    mergeWrapper: config.ksm?.execBin ?? null,
    firecrackerBin,
    uffdHandlerBin: config.hugePages?.handlerBin ?? null,
    readFile: readFileSync,
    groups: host.groups,
    clock: deps.clock,
    fetch: deps.fetch,
    run: deps.runCommand,
    spawn: deps.spawn,
  });
}
