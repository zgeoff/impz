const shellShebang = /^#!.*[/ ](?:ba|da|k)?sh(?: .*)?$/u;

// A file with no .sh name is a shell script when its first line is a shell shebang or a ShellCheck
// shell directive, as the shared shell check, which scans the .sh names, leaves it unchecked.
export function isExtensionlessShell(path: string, firstLine: string): boolean {
  return (
    !path.endsWith('.sh') &&
    (shellShebang.test(firstLine) || firstLine.startsWith('# shellcheck shell='))
  );
}
