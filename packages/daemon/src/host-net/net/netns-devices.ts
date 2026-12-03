import { existsSync } from 'node:fs';
import { runCommand } from '../../platform/process/run-command';
import type { CommandRunner } from '../../platform/process/run-command';
import { buildNamespaceSteps, buildStandaloneSteps } from './build-namespace-steps';
import type { NamespacePlan, NamespaceStep, StandalonePlan } from './build-namespace-steps';

export interface NetnsDevices {
  // Builds the namespace again from nothing, so a half-built one never stays.
  readonly setupNamespace: (plan: NamespacePlan) => Promise<void>;
  readonly setupStandalone: (plan: StandalonePlan) => Promise<void>;

  // Takes the veth's host end, and with it the routes through it, before the namespace.
  readonly removeNamespace: (netns: string, hostIf: string | null) => Promise<void>;
  readonly probeNamespace: (netns: string, hostIf: string | null) => boolean;
}

const NETNS_DIR = '/var/run/netns';

export function createNetnsDevices(run: CommandRunner = runCommand): NetnsDevices {
  const runStep = async (step: Readonly<NamespaceStep>): Promise<void> => {
    const options = step.stdin === undefined ? {} : { stdin: step.stdin };

    const result = await run(step.argv, options);

    if (result.exitCode !== 0) {
      throw new Error(`${step.argv.join(' ')}: ${result.stderr.trim()}`);
    }
  };

  const removeNamespace = async (netns: string, hostIf: string | null): Promise<void> => {
    const tolerated = ['cannot find', 'does not exist', 'no such file'];

    for (const argv of [
      ...(hostIf === null ? [] : [['ip', 'link', 'del', hostIf]]),
      ['ip', 'netns', 'del', netns],
    ]) {
      const result = await run(argv);

      const stderr = result.stderr.toLowerCase();

      if (result.exitCode !== 0 && !tolerated.some((fragment) => stderr.includes(fragment))) {
        throw new Error(`${argv.join(' ')}: ${result.stderr.trim()}`);
      }
    }
  };

  const createNamespace = async (
    netns: string,
    hostIf: string | null,
    steps: readonly NamespaceStep[],
  ): Promise<void> => {
    await removeNamespace(netns, hostIf);

    try {
      for (const step of steps) {
        await runStep(step);
      }
    } catch (error) {
      await removeNamespace(netns, hostIf).catch(() => {});

      throw error;
    }
  };

  return {
    setupNamespace: (plan) => createNamespace(plan.netns, plan.hostIf, buildNamespaceSteps(plan)),
    setupStandalone: (plan) => createNamespace(plan.netns, null, buildStandaloneSteps(plan)),
    removeNamespace,
    probeNamespace: (netns, hostIf) =>
      existsSync(`${NETNS_DIR}/${netns}`) &&
      (hostIf === null || existsSync(`/sys/class/net/${hostIf}`)),
  };
}
