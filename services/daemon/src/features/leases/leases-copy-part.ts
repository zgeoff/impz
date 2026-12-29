import { defineCopyPart } from '../../core/definition/define-copy-part';

export const leasesCopyPart = defineCopyPart('leases', {
  twin: 'silent',
  same: 'drop',
  kept: 'silent',
});
