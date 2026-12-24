import { EGRESS_MODE_TRAITS } from '@impz/api';
import { requireFeatures } from '@impz/client';
import invariant from 'tiny-invariant';
import { nameArg } from '../args/name-arg';
import { defineCommand } from '../cli/define-command';
import { runAction } from '../cli/run-action';
import { printTrustWarnings } from '../output/print-trust-warnings';
import { formatPolicy, parsePolicy } from '../parse/parse-policy';

export const setPolicyCommand = defineCommand({
  name: 'set-policy',
  description: "Set an imp's egress policy: open, public, box with --allow, or none",
  args: {
    name: nameArg,
    mode: { type: 'positional', description: 'open, public, box or none', required: true },
    allow: {
      type: 'string',
      description: 'what a box may reach: hosts, *.domains, IP addresses or CIDRs, comma-separated',
    },
  },
  run: (ctx) =>
    runAction(ctx.extensions.impz, async (client) => {
      const policy = parsePolicy(ctx.values.mode, ctx.values.allow);

      invariant(policy !== undefined, 'a mode gives a policy');

      if (EGRESS_MODE_TRAITS[policy.mode].isPublic) {
        await requireFeatures(client, { publicEgress: 'refuse the public egress policy' });
      }

      const current = await client.imps.setPolicy({ name: ctx.values.name, policy });

      ctx.extensions.impz.print(current, formatPolicy);

      await printTrustWarnings(client, ctx.extensions.impz.io, ctx.values.name);
    }),
});
