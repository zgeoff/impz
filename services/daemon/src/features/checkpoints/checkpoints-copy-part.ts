import { defineCopyPart } from '../../core/definition/define-copy-part';

export const checkpointsCopyPart = defineCopyPart('checkpoints', {
  twin: 'silent',
  same: 'carry',
  kept: 'carry',
});
