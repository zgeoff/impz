import { formatShellWord } from '@impz/shared/test-utils/format-shell-word';
import { createStubBin } from '@zgeoff/testing/bin';

interface StubZfsMount {
  readonly dataset: string;

  // the directory that holds the dataset's files
  readonly directoryPath: string;
}

// Stands in for mount and umount: the mount point shows the dataset's files only while it is
// mounted, and is an empty directory again afterwards. Any other dataset fails to mount.
export function createStubZfsMount(stubs: string, stub: StubZfsMount): void {
  createStubBin(stubs, 'mount', {
    script: `#!/bin/bash
case "$1 $2 $3" in
  "-t zfs "${formatShellWord(stub.dataset)}) rmdir "$4" && ln -s ${formatShellWord(stub.directoryPath)} "$4" ;;
  *) echo "filesystem '$3' cannot be mounted: No such file or directory" >&2; exit 1 ;;
esac`,
  });

  createStubBin(stubs, 'umount', { script: '#!/bin/bash\nrm "$1" && mkdir "$1"' });
}
