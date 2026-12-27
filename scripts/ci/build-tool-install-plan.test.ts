import { expect, test } from 'bun:test';
import { buildToolInstallPlan } from './build-tool-install-plan.ts';
import type { ToolContents, ToolInstallPlan } from './types.ts';

test.each<
  [string, ToolContents, Pick<ToolInstallPlan, 'extraction' | 'copy' | 'pathEntry' | 'probe'>]
>([
  [
    'copies a bare binary into the shared bin and puts the bin on the PATH',
    { kind: 'binary' },
    {
      extraction: null,
      copy: { from: '/temp/tool/download', to: '/temp/bin/tool' },
      pathEntry: '/temp/bin',
      probe: '/temp/bin/tool',
    },
  ],
  [
    'extracts an archived binary into a clean folder, then copies it into the shared bin',
    { kind: 'archived-binary', member: 'dist/tool' },
    {
      extraction: { folder: '/temp/tool/extracted', member: 'dist/tool' },
      copy: { from: '/temp/tool/extracted/dist/tool', to: '/temp/bin/tool' },
      pathEntry: '/temp/bin',
      probe: '/temp/bin/tool',
    },
  ],
  [
    'extracts an archived folder into a clean folder and puts that folder on the PATH',
    { kind: 'archived-folder', member: 'tool', binary: 'tool-cli' },
    {
      extraction: { folder: '/temp/tool/extracted', member: 'tool' },
      copy: null,
      pathEntry: '/temp/tool/extracted/tool',
      probe: '/temp/tool/extracted/tool/tool-cli',
    },
  ],
])('it %s', (_label, contents, steps) => {
  const tool = {
    repo: 'example/tool',
    version: '1.2.3',
    sha256: 'a'.repeat(64),
    tag: 'v1.2.3',
    asset: 'tool-1.2.3.tar.gz',
    contents,
  };

  expect(buildToolInstallPlan('tool', tool, '/temp')).toStrictEqual({
    name: 'tool',
    version: '1.2.3',
    sha256: 'a'.repeat(64),
    download: {
      repo: 'example/tool',
      tag: 'v1.2.3',
      asset: 'tool-1.2.3.tar.gz',
      path: '/temp/tool/download',
    },
    ...steps,
  });
});
