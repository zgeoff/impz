import type { Log } from '../core/tables/types';
import { getImpdLogger } from '../platform/process/get-impd-logger';
import type { ImpdArea } from '../platform/process/get-impd-logger';

export function buildImpdLog(area: ImpdArea): Log {
  const logger = getImpdLogger(area);

  return {
    info: (message, fields) => {
      logger.info(message, fields ?? {});
    },
    warn: (message, fields) => {
      logger.warning(message, fields ?? {});
    },
    error: (message, fields) => {
      logger.error(message, fields ?? {});
    },
  };
}
