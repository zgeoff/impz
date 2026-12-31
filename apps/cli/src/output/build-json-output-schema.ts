import { buildProtocolSchema } from '@impz/api';
import * as z from 'zod';

const CommandOutputSchema = z
  .object({
    procedure: z.string(),
    schema: z.record(z.string(), z.unknown()).readonly(),
  })
  .readonly();

export const JsonOutputSchemaSchema = z
  .object({ outputs: z.record(z.string(), CommandOutputSchema).readonly() })
  .readonly();

export type JsonOutputSchema = z.infer<typeof JsonOutputSchemaSchema>;

// the outputs that programs outside this repo read
const COVERED_OUTPUTS = {
  info: 'system.info',
  get: 'imps.get',
  list: 'imps.list',
  'system copy-database': 'system.copyDatabase',
  'hosts read-key': 'hosts.readKey',
  'hosts trust': 'hosts.trust',
  'hosts untrust': 'hosts.untrust',
  'hosts list-trusted': 'hosts.listTrusted',
} as const;

export function buildJsonOutputSchema(): JsonOutputSchema {
  const procedures = buildProtocolSchema().procedures;

  return {
    outputs: Object.fromEntries(
      Object.entries(COVERED_OUTPUTS).flatMap(([command, procedure]) => {
        const answer = procedures[procedure];

        // A build that leaves a feature out has no answer to describe for its commands.
        if (answer === undefined) {
          return [];
        }

        if (answer.stream) {
          throw new Error(`impz ${command} prints ${procedure}, which is not one answer`);
        }

        return [[command, { procedure, schema: answer.output }]];
      }),
    ),
  };
}
