import { requireImp } from './run-imp';
import { runImpdScript } from './run-impd-script';

export function buildSleepKeyScript(impId: string): string {
  return [
    "const { readTaggedArtifact } = await load('core/files/artifacts/read-tagged-artifact');",
    "const { buildSleepTag } = await load('core/files/build-sleep-tag');",
    `const artifact = await readTaggedArtifact(db, buildSleepTag(${JSON.stringify(impId)}));`,
    "console.log(artifact?.storageKey ?? '');",
  ].join('\n');
}

export function toSleepMemoryPath(name: string, storageKey: string): string {
  if (storageKey === '') {
    throw new Error(`${name} has no sleep memory under its sleep tag`);
  }

  return `/var/lib/imp/artifacts/${storageKey}/mem`;
}

// A sleep keeps its memory as the `mem` part of the `sleep` artifact under the imp's tag, in
// `/var/lib/imp/artifacts` on both storage backends. Call it right after the imp's sleep.
export async function readSleepMemoryPath(name: string): Promise<string> {
  const imp = await requireImp(name);
  const storageKey = await runImpdScript(buildSleepKeyScript(imp.id));

  return toSleepMemoryPath(name, storageKey.trim());
}
