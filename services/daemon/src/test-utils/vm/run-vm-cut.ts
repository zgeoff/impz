import { isOneOf } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { createVmFixture } from './create-vm-fixture';
import { VM_CALLS } from './vm-calls';

const [directory, kernel, call, moment] = process.argv.slice(2);

invariant(
  directory !== undefined &&
    directory !== '' &&
    kernel !== undefined &&
    call !== undefined &&
    isOneOf(call, [
      'dialAgent',
      'growDisk',
      'readGuestMemory',
      'requestPluggedMib',
      'launch',
      'inspect',
      'listVMs',
      'listMemoryVMs',
      'pause',
      'resume',
      'stop',
    ] as const),
);

invariant(moment !== undefined && moment !== '');

const fixture = createVmFixture(directory, kernel, { call, moment });

await VM_CALLS[call](fixture);

throw new Error(`the ${moment} interruption was never reached in ${call}`);
