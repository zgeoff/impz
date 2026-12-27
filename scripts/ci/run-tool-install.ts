import { dirname } from 'node:path';
import type { ToolInstallDependencies, ToolInstallOutcome, ToolInstallPlan } from './types.ts';

export async function runToolInstall(
  plan: ToolInstallPlan,
  dependencies: ToolInstallDependencies,
): Promise<ToolInstallOutcome> {
  const { GH_TOKEN: _token, ...envWithoutToken } = dependencies.env;

  dependencies.createFolder(dirname(plan.download.path));

  // through gh with the job's token: under load, GitHub answers an anonymous release download with
  // a 504 Gateway Timeout for as long as the load lasts
  const download = [
    'gh',
    'release',
    'download',
    plan.download.tag,
    '--repo',
    plan.download.repo,
    '--pattern',
    plan.download.asset,
    '--output',
    plan.download.path,
    '--clobber',
  ];

  const downloadExit = await dependencies.runCommand(download, dependencies.env);

  if (downloadExit !== 0) {
    return { kind: 'command-failed', command: 'gh release download', exitCode: downloadExit };
  }

  const sha256 = new Bun.CryptoHasher('sha256')
    .update(dependencies.readFile(plan.download.path))
    .digest('hex');

  if (sha256 !== plan.sha256) {
    return { kind: 'sum-mismatch', sha256 };
  }

  if (plan.extraction !== null) {
    dependencies.removeFolder(plan.extraction.folder);
    dependencies.createFolder(plan.extraction.folder);

    const extract = [
      'tar',
      '-xf',
      plan.download.path,
      '-C',
      plan.extraction.folder,
      plan.extraction.member,
    ];

    const extractExit = await dependencies.runCommand(extract, envWithoutToken);

    if (extractExit !== 0) {
      return { kind: 'command-failed', command: 'tar', exitCode: extractExit };
    }
  }

  if (plan.copy !== null) {
    dependencies.createFolder(dirname(plan.copy.to));
    dependencies.writeExecutable(plan.copy.from, plan.copy.to);
  }

  // the probe runs the downloaded binary, which needs no GitHub access
  const probeExit = await dependencies.runCommand([plan.probe, '--version'], envWithoutToken);

  if (probeExit !== 0) {
    return { kind: 'command-failed', command: `${plan.name} --version`, exitCode: probeExit };
  }

  dependencies.writePathEntry(plan.pathEntry);

  return { kind: 'installed' };
}
