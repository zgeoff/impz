import { buildChangedPagesReport } from '@impz/daemon/test-utils/bench/build-changed-pages-report';
import { readChangedPages } from '@impz/daemon/test-utils/bench/count-changed-pages';
import { parseCountChangedPagesArgs } from '@impz/daemon/test-utils/bench/parse-count-changed-pages-args';
import { wireChangedPagesFS } from '@impz/daemon/test-utils/bench/wire-changed-pages-fs';
import { writeStderr } from '../lib/write-stderr';
import { writeStdoutLine } from '../lib/write-stdout-line';

// The pages that differ from the base are what a dirty-page diff would write;
// it runs where both files are, in the dev container:
//   bun scripts/bench/count-changed-pages.ts <base> <snapshot>

const paths = parseCountChangedPagesArgs(process.argv.slice(2));

if (typeof paths === 'string') {
  writeStderr(`count-changed-pages: ${paths}\n`);

  process.exit(2);
}

const changed = readChangedPages(wireChangedPagesFS(), paths.basePath, paths.nextPath);

writeStdoutLine(JSON.stringify(buildChangedPagesReport(changed)));
