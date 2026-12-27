import { join } from 'node:path';
import { match } from 'ts-pattern';
import type { PinnedTool, ToolInstallPlan } from './types.ts';

export function buildToolInstallPlan(
  name: string,
  tool: PinnedTool,
  runnerTempPath: string,
): ToolInstallPlan {
  const work = join(runnerTempPath, name);
  const download = join(work, 'download');
  const extracted = join(work, 'extracted');
  const bin = join(runnerTempPath, 'bin');
  const installed = join(bin, name);

  const steps = match(tool.contents)
    .with({ kind: 'binary' }, () => ({
      extraction: null,
      copy: { from: download, to: installed },
      pathEntry: bin,
      probe: installed,
    }))
    .with({ kind: 'archived-binary' }, (contents) => ({
      extraction: { folder: extracted, member: contents.member },
      copy: { from: join(extracted, contents.member), to: installed },
      pathEntry: bin,
      probe: installed,
    }))
    .with({ kind: 'archived-folder' }, (contents) => ({
      extraction: { folder: extracted, member: contents.member },
      copy: null,
      pathEntry: join(extracted, contents.member),
      probe: join(extracted, contents.member, contents.binary),
    }))
    .exhaustive();

  return {
    name,
    version: tool.version,
    sha256: tool.sha256,
    download: { repo: tool.repo, tag: tool.tag, asset: tool.asset, path: download },
    ...steps,
  };
}
