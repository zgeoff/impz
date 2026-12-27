import { appendFileSync, chmodSync, copyFileSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import type { ToolInstallDependencies } from './types.ts';

export function buildToolInstallDependencies(
  env: Readonly<Record<string, string | undefined>>,
  githubPath: string,
): ToolInstallDependencies {
  return {
    env,
    runCommand: (command, commandEnv) =>
      Bun.spawn([...command], { env: commandEnv, stdio: ['inherit', 'inherit', 'inherit'] }).exited,
    readFile: (path) => readFileSync(path),
    removeFolder: (path) => {
      rmSync(path, { recursive: true, force: true });
    },
    createFolder: (path) => {
      mkdirSync(path, { recursive: true });
    },
    writeExecutable: (from, to) => {
      copyFileSync(from, to);
      chmodSync(to, 0o755);
    },
    writePathEntry: (entry) => {
      appendFileSync(githubPath, `${entry}\n`);
    },
  };
}
