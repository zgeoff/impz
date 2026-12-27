import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { match } from 'ts-pattern';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { parseDiskStage } from './parse-disk-stage';

export function removeXfsStaging(
  directory: string,
  names: readonly string[],
  openOperationIds: ReadonlySet<string>,
): void {
  for (const name of names) {
    const stage = parseDiskStage(name, openOperationIds);

    const shouldRemove = match(stage)
      .with('old', 'replacement', () => true)
      .with('open', null, () => false)
      .exhaustive();

    if (shouldRemove) {
      rmSync(join(directory, name), { recursive: true, force: true });
      getImpdLogger('storage').info('removed disk stage {name} of finished work', { name });
    }
  }
}
