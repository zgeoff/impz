import { DISK_CALLS } from './disk-calls';
import { startDiskImpd } from './start-disk-impd';
import { DiskCallSchema, ResourceSchema } from './types';

const resource = ResourceSchema.parse(JSON.parse(process.argv[2] ?? ''));
const call = DiskCallSchema.parse(process.argv[3]);

const driver = await startDiskImpd(
  new AsyncDisposableStack(),
  resource,
  process.argv[4] === 'cloned',
);

if (process.argv[4] !== 'before') {
  await DISK_CALLS[call](driver);
}

if (process.argv[4] === 'cloned') {
  throw new Error('no dataset was cloned');
}

process.kill(process.pid, 'SIGKILL');
