import { requireFeatures } from '@impz/client';
import { choice, integer } from 'gunshi/combinators';
import { defineCommand } from '../cli/define-command';
import { runAction } from '../cli/run-action';
import { formatApiCalls, formatAudit, formatRefusedRequests } from '../output/format-table';

export const auditCommand = defineCommand({
  name: 'audit',
  description:
    'Show requests the broker sent with a credential or refused, or calls to impd, newest first',
  args: {
    name: {
      type: 'positional',
      description: 'imp: its ID, name or project/name (default: every imp)',
      required: false,
    },
    kind: choice(['broker', 'refused', 'api'] as const, {
      description:
        'broker: requests with a credential (default); refused: requests the broker refused; api: calls that changed impd',
    }),
    limit: integer({ min: 1, max: 1000, description: 'how many rows (default 100, at most 1000)' }),
  },
  run: (ctx) =>
    runAction(ctx.extensions.impz, async (client) => {
      const limit = ctx.values.limit;
      const kind = ctx.values.kind ?? 'broker';

      const input = {
        ...(ctx.values.name !== undefined && { name: ctx.values.name }),
        ...(limit !== undefined && { limit }),
      };

      if (kind === 'api') {
        const calls = await client.audit.calls(input);

        ctx.extensions.impz.print(calls, formatApiCalls);

        return;
      }

      if (kind === 'refused') {
        await requireFeatures(client, { brokerRefusals: 'not know the call' });

        const refused = await client.audit.refused(input);

        ctx.extensions.impz.print(refused, formatRefusedRequests);

        return;
      }

      const entries = await client.audit.list(input);

      ctx.extensions.impz.print(entries, formatAudit);
    }),
});
