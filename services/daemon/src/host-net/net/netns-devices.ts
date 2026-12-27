import { existsSync } from 'node:fs';
import type { CommandRunner } from '../../platform/process/command-runner';
import {
  buildNamespaceSteps,
  buildRulesetStep,
  buildStandaloneSteps,
  hasNamespaceIpv6,
} from './build-namespace-steps';
import type { NamespacePlan, NamespaceStep, StandalonePlan } from './build-namespace-steps';

export interface NetnsDevices {
  // Builds the namespace again from nothing, so a half-built one never stays.
  readonly setupNamespace: (plan: NamespacePlan) => Promise<void>;

  // Loads the plan's table in place of the one that stands, as a claiming namespace opens.
  readonly writeRuleset: (plan: NamespacePlan) => Promise<void>;
  readonly setupStandalone: (plan: StandalonePlan) => Promise<void>;

  // Takes the veth's host end, and with it the routes through it, before the namespace.
  readonly removeNamespace: (netns: string, hostIf: string | null) => Promise<void>;

  // Whether the plan's namespace stands whole. The host's routes are the last step of a build, so
  // a namespace that a crash cut part way through has no route and is built again.
  readonly probeNamespace: (plan: NamespacePlan) => Promise<boolean>;
}

const NETNS_DIR = '/var/run/netns';

export function createNetnsDevices(
  run: CommandRunner,
  isFilePresent: (path: string) => boolean = existsSync,
): NetnsDevices {
  const runStep = async (step: Readonly<NamespaceStep>): Promise<void> => {
    const options = step.stdin === undefined ? {} : { stdin: step.stdin };

    const result = await run(step.argv, options);

    if (result.exitCode !== 0) {
      throw new Error(formatStepFailure(step, result.stderr));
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
    writeRuleset: (plan) => runStep(buildRulesetStep(plan)),
    setupStandalone: (plan) => createNamespace(plan.netns, null, buildStandaloneSteps(plan)),
    removeNamespace,
    probeNamespace: async (plan) => {
      if (!isFilePresent(`${NETNS_DIR}/${plan.netns}`)) {
        return false;
      }

      const routes = [
        ['ip', 'route', 'show', `${plan.outsideIp}/32`, 'dev', plan.hostIf],
        ...(hasNamespaceIpv6(plan) && plan.outsideIp6 !== null
          ? [['ip', '-6', 'route', 'show', `${plan.outsideIp6}/128`, 'dev', plan.hostIf]]
          : []),
      ];

      for (const argv of routes) {
        const result = await run(argv);

        if (result.exitCode !== 0) {
          if (result.stderr.includes(`Cannot find device "${plan.hostIf}"`)) {
            return false;
          }

          throw new Error(formatStepFailure({ argv }, result.stderr));
        }

        if (result.stdout.trim() === '') {
          return false;
        }
      }

      return true;
    },
  };
}

const BATCH_FAILURE = /Command failed \S*:(?<lineNumber>\d+)/v;

// A failed `ip -batch` names its line in stderr, and the message quotes that line. When ip exits
// while parsing, it names none, so the message quotes every line of the batch.
function formatStepFailure(step: Readonly<NamespaceStep>, stderr: string): string {
  const message = `${step.argv.join(' ')}: ${stderr.trim()}`;

  if (step.stdin === undefined || !step.argv.includes('-batch')) {
    return message;
  }

  const lines = step.stdin.split('\n').filter((line) => line !== '');
  const lineNumber = BATCH_FAILURE.exec(stderr)?.groups?.['lineNumber'];
  const line = lineNumber === undefined ? undefined : lines[Number(lineNumber) - 1];

  return line === undefined
    ? `${message} (batch: ${lines.join('; ')})`
    : `${message} (line ${lineNumber ?? ''}: ${line})`;
}
