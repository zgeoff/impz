import { lstatSync } from 'node:fs';
import { $ } from 'bun';
import { isExtensionlessShell } from './is-extensionless-shell.ts';

// Runs shellcheck and shfmt over each tracked shell script that has no .sh name, which the shared
// shell check leaves out. Run it from the repo's root.
async function main(): Promise<void> {
  const listed = await $`git ls-files -z`.text();

  const scripts: string[] = [];

  // a symlink holds the file it points to under another name, and a submodule is no file
  const paths = listed.split('\0').filter((name) => name !== '' && lstatSync(name).isFile());

  for (const path of paths) {
    const head = await Bun.file(path).slice(0, 200).text();

    if (isExtensionlessShell(path, head.split('\n')[0] ?? '')) {
      scripts.push(path);
    }
  }

  if (scripts.length === 0) {
    return;
  }

  const shellcheck = await $`shellcheck --external-sources -- ${scripts}`.nothrow();
  const shfmt = await $`shfmt -d -- ${scripts}`.nothrow();

  if (shellcheck.exitCode !== 0 || shfmt.exitCode !== 0) {
    process.exitCode = 1;
  }
}

if (import.meta.main) {
  await main();
}
