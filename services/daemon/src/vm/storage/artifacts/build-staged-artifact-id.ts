import { match } from 'ts-pattern';
import type { CommitStagedRequest } from './types';

// The ID that a staged commit gives its artifact. A rerun of the same work builds the same one.
export function buildStagedArtifactId(kind: CommitStagedRequest['kind'], name: string): string {
  const prefix = match(kind)
    .with('sleep', () => 'sl')
    .with('boot-template', () => 'bt')
    .with('checkpoint-history', () => 'ch')
    .exhaustive();

  return `${prefix}-${name}`;
}
