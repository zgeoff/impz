import { match } from 'ts-pattern';
import type { ArtifactKind } from './types';

// The ID is also the storage key of a new artifact, so two artifacts with the same bytes never
// share files.
export function buildArtifactID(kind: ArtifactKind, nowMs: number): string {
  const prefix = match(kind)
    .with('image', () => 'img')
    .with('template', () => 'tpl')
    .with('checkpoint', () => 'cp')
    .with('sleep', () => 'sl')
    .with('boot-template', () => 'bt')
    .with('move-disk', () => 'md')
    .with('system-drive', () => 'sd')
    .with('checkpoint-history', () => 'ch')
    .with('backup', () => 'bk')
    .with('watchdog', () => 'wd')
    .exhaustive();

  return `${prefix}-${Bun.randomUUIDv7('hex', nowMs)}`;
}
