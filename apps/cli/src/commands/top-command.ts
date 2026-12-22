import { watchEvents } from '@impz/client';
import type { Imp } from '@impz/client';
import { formatBytes, formatDuration } from '@impz/shared';
import { ignoreRejection } from '@zgeoff/std';
import { jsonArg, nameArg } from '../args/name-arg';
import { cpuLimitArg, cpuWeightArg, readCpuArgs } from '../args/read-cpu-args';
import { labelArg, projectArg, readPlacementArgs } from '../args/read-placement-args';
import { requirePlacementFeature } from '../args/require-placement-feature';
import { defineCommand } from '../cli/define-command';
import { runAction } from '../cli/run-action';
import { toSignalExitCode } from '../cli/to-signal-exit-code';
import { UsageError } from '../cli/usage-error';
import { formatCpuUse } from '../output/format-cpu-use';
import { formatDiskUse } from '../output/format-disk-use';
import { formatImp } from '../output/format-imp';
import { formatOutput, formatTable } from '../output/format-output';
import { parseCount } from '../parse/parse-size';

const TOP_REFRESH_MS = 2000;
const TOP_EVENT_DEBOUNCE_MS = 200;
const HIDE_CURSOR = '\u001B[?25l';
const SHOW_CURSOR = '\u001B[?25h';
const ENDING_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;

export const setCommand = defineCommand({
  name: 'set',
  description:
    "Change an imp's CPU limit or weight (at once when running), its vCPUs (stopped only), its HTTP port, its project or its labels",
  args: {
    name: nameArg,
    'cpu-limit': cpuLimitArg,
    'cpu-weight': cpuWeightArg,
    cpus: { type: 'string', description: 'vCPU count; the imp must be stopped' },
    'http-port': { type: 'string', description: "the port the imp's URL reaches" },
    project: {
      ...projectArg,
      description: 'move the imp to this project; its host label becomes name--project',
    },
    'no-project': {
      type: 'boolean',
      conflicts: 'project',
      description: 'take the imp out of its project',
    },
    label: {
      ...labelArg,
      description: 'KEY=VALUE; give it once per label. The labels you give replace every label',
    },
    json: jsonArg,
  },
  run: (ctx) =>
    runAction(ctx.extensions.impz, async (client) => {
      const change = {
        ...readCpuArgs(ctx.values),
        ...(ctx.values.cpus !== undefined && { vcpus: parseCount(ctx.values.cpus, 'cpus') }),
        ...(ctx.values['http-port'] !== undefined && {
          httpPort: parseCount(ctx.values['http-port'], 'http-port'),
        }),
        ...readPlacementArgs(ctx.values),
        ...(ctx.values['no-project'] === true && { project: null }),
      };

      if (Object.keys(change).length === 0) {
        throw new UsageError(
          'impz set needs --cpu-limit, --cpu-weight, --cpus, --http-port, --project, --no-project or --label',
        );
      }

      await requirePlacementFeature(client, change, 'ignore the project and labels');

      const imp = await client.imps.update({ name: ctx.values.name, ...change });

      // the update holds either way, so this warns and the exit stays 0
      if (imp.warning !== undefined) {
        ctx.extensions.impz.io.printError(`impz: ${imp.warning}`);
      }

      ctx.extensions.impz.io.print(formatOutput(imp, ctx.values.json, formatImp));
    }),
});

/* @internal */
export function formatTop(imps: readonly Imp[]): string {
  const sorted = imps.toSorted(
    (left, right) =>
      (right.resources?.sample?.cpuPercent ?? -1) - (left.resources?.sample?.cpuPercent ?? -1) ||
      left.name.localeCompare(right.name),
  );

  return formatTable(
    [
      'NAME',
      'STATE',
      'CPU',
      'WEIGHT',
      'THROTTLED',
      'RAM',
      'DISK',
      'NET IN',
      'NET OUT',
      'WAKES',
      'AWAKE',
    ],
    sorted.map((imp) => {
      const sample = imp.resources?.sample;

      return [
        imp.name,
        imp.state,
        formatCpuUse(imp),
        String(imp.cpu?.weight ?? '-'),
        sample === undefined ? '-' : formatDuration(sample.cpuThrottledMs),
        imp.ramMib === undefined ? '-' : `${String(imp.ramMib)} MiB`,
        formatDiskUse(imp),
        sample === undefined ? '-' : formatBytes(sample.netRxBytes),
        sample === undefined ? '-' : formatBytes(sample.netTxBytes),
        String(imp.resources?.wakeCount ?? '-'),
        imp.resources === undefined ? '-' : formatDuration(imp.resources.awakeMs),
      ];
    }),
  );
}

export const topCommand = defineCommand({
  name: 'top',
  description: "Watch every imp's CPU, memory and traffic",
  args: {
    once: { type: 'boolean', description: 'print the table once and exit' },
    json: jsonArg,
  },
  run: (ctx) =>
    runAction(ctx.extensions.impz, async (client) => {
      const imps = await client.imps.list();

      if (ctx.values.once === true || ctx.values.json === true) {
        ctx.extensions.impz.io.print(formatOutput(imps, ctx.values.json, formatTop));

        return;
      }

      const refresh = { wake: (): void => {} };

      for (const signal of ENDING_SIGNALS) {
        process.once(signal, () => {
          process.stdout.write(`${SHOW_CURSOR}\n`);
          process.exit(toSignalExitCode(signal) ?? 1);
        });
      }

      process.stdout.write(HIDE_CURSOR);

      const watchRefreshes = async (): Promise<void> => {
        try {
          await watchEvents(client, {
            onEvent: (event) => {
              if (event.ev !== 'ImpAdded' || event.reason !== 'snapshot') {
                refresh.wake();
              }
            },
          });
        } catch {
          // the clock still refreshes
        }
      };

      ignoreRejection(watchRefreshes(), 'the timer still refreshes the table');

      for (let listed = imps; ; listed = await client.imps.list()) {
        process.stdout.write(`\u001B[H\u001B[2J${formatTop(listed)}\n`);

        const waiting = Promise.withResolvers<undefined>();

        const timer = setTimeout(() => {
          waiting.resolve(undefined);
        }, TOP_REFRESH_MS);

        refresh.wake = () => {
          setTimeout(() => {
            waiting.resolve(undefined);
          }, TOP_EVENT_DEBOUNCE_MS);
        };

        await waiting.promise;

        clearTimeout(timer);
      }
    }),
});
