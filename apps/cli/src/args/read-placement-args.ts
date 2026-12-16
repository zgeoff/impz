import { LabelsSchema, ProjectNameSchema } from '@impz/api';
import { UsageError } from '../cli/usage-error';

export const projectArg = {
  type: 'string',
  description: 'the project the imp sits in; its host label is name--project',
} as const;

export const labelArg = {
  type: 'string',
  multiple: true,
  description: 'KEY=VALUE; give it once per label',
} as const;

interface PlacementArgs {
  readonly project?: string | undefined;
  readonly label?: readonly string[] | undefined;
}

// The project and labels a command names, each left out when it names none.
export function readPlacementArgs(args: Readonly<PlacementArgs>): {
  readonly project?: string;
  readonly labels?: Readonly<Record<string, string>>;
} {
  return {
    ...(args.project !== undefined && { project: parseProject(args.project) }),
    ...(args.label !== undefined && { labels: parseLabels(args.label) }),
  };
}

function parseProject(text: string): string {
  const parsed = ProjectNameSchema.safeParse(text);

  if (!parsed.success) {
    throw new UsageError(`--project ${text}: ${parsed.error.issues[0]?.message ?? 'not valid'}`);
  }

  return parsed.data;
}

function parseLabels(entries: readonly string[]): Readonly<Record<string, string>> {
  const pairs = new Map<string, string>();

  for (const entry of entries) {
    const at = entry.indexOf('=');
    const key = entry.slice(0, at);

    if (at < 1) {
      throw new UsageError(`--label ${entry}: want KEY=VALUE`);
    }

    if (pairs.has(key)) {
      throw new UsageError(`--label ${key} is given twice`);
    }

    pairs.set(key, entry.slice(at + 1));
  }

  const parsed = LabelsSchema.safeParse(Object.fromEntries(pairs));

  if (!parsed.success) {
    throw new UsageError(`--label: ${parsed.error.issues[0]?.message ?? 'not valid'}`);
  }

  return parsed.data;
}
