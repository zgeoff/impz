import { getErrorMessage } from '@impz/shared';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { ERROR_STATUS_MAP } from '../error-status-map';
import { withInternalErrors } from '../with-internal-errors';
import { encodePeerError } from './encode-peer-error';

interface PeerCall {
  readonly next: () => Promise<unknown>;
}

// A failure that no step planned for answers as an internal error and never carries its text.
export const peerHandlerOptions = {
  errorStatusMap: { ...ERROR_STATUS_MAP },
  errorResponseBodyEncoder: encodePeerError,
  clientInterceptors: [
    (call: PeerCall) =>
      withInternalErrors(
        () => call.next(),
        (failure) => {
          getImpdLogger('move').error('{error}', { error: getErrorMessage(failure) });
        },
      ),
  ],
};
