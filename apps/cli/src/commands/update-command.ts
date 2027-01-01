import { nameArg } from '../args/name-arg';
import { cpuLimitArg, cpuWeightArg, readCpuArgs } from '../args/read-cpu-args';
import { labelArg, projectArg, readPlacementArgs } from '../args/read-placement-args';
import { requirePlacementFeature } from '../args/require-placement-feature';
import { defineCommand } from '../cli/define-command';
import { runAction } from '../cli/run-action';
import { UsageError } from '../cli/usage-error';
import { runImpChange } from '../operations/run-imp-change';
import { formatImp } from '../output/format-imp';
import { parseCount, parseSize } from '../parse/parse-size';

export const updateCommand = defineCommand({
  name: 'update',
  description:
    "Change an imp's CPU limit or weight (at once when running), its vCPUs (stopped only), its HTTP port, its project, its labels or its disk size",
  args: {
    name: nameArg,
    'cpu-limit': cpuLimitArg,
    'cpu-weight': cpuWeightArg,
    cpus: { type: 'string', description: 'vCPU count; the imp must be stopped' },
    disk: {
      type: 'string',
      description:
        "new disk size, with a unit (64g); the guest's filesystem grows into it. It never shrinks, and goes with no other change",
    },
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

      const impz = ctx.extensions.impz;

      if (ctx.values.disk !== undefined) {
        if (Object.keys(change).length > 0) {
          throw new UsageError('--disk goes with no other change; run impz update once for each');
        }

        const diskMib = parseSize(ctx.values.disk);

        const grown = await runImpChange(client, impz.io, {
          host: impz.host,
          send: (waits) => client.imps.resizeDisk({ name: ctx.values.name, diskMib, ...waits }),
        });

        impz.print(grown, formatImp);

        return;
      }

      if (Object.keys(change).length === 0) {
        throw new UsageError(
          'impz update needs --cpu-limit, --cpu-weight, --cpus, --disk, --http-port, --project, --no-project or --label',
        );
      }

      await requirePlacementFeature(client, change, 'ignore the project and labels');

      const imp = await runImpChange(client, impz.io, {
        host: impz.host,
        send: (waits) => client.imps.update({ name: ctx.values.name, ...change, ...waits }),
      });

      // the update holds either way, so each of these warns and the exit stays 0
      for (const warning of [imp.warning, imp.public?.warning]) {
        if (warning !== undefined) {
          impz.io.printError(`impz: ${warning}`);
        }
      }

      impz.print(imp, formatImp);
    }),
});
