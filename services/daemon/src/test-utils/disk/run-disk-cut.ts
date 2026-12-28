import { toTagged } from '@zgeoff/std';
import type { StageMark } from '../../core/drivers/disk/types';
import { DISK_CALLS } from './disk-calls';
import { startDiskImpd } from './start-disk-impd';
import { DiskCallSchema, ResourceSchema } from './types';

const resource = ResourceSchema.parse(JSON.parse(process.argv[2] ?? ''));
const call = DiskCallSchema.parse(process.argv[3]);

const driver = await startDiskImpd(new AsyncDisposableStack(), resource, process.argv[4]);

if (process.argv[4] !== 'before') {
  await DISK_CALLS[call](driver, toTagged<StageMark>(process.argv[5] ?? ''));
}

if (process.argv[4] === 'cloned' || process.argv[4] === 'saved') {
  throw new Error(`did not reach ${process.argv[4]}`);
}

process.kill(process.pid, 'SIGKILL');
