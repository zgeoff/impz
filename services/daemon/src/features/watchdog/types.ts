import type { Log } from '../../core/tables/types';
import type { WatchdogSettings } from './read-watchdog-config';

// the record that guest activity hands to those who follow it
export interface WatchedImp {
  readonly id: string;
  readonly name: string;
  readonly vmId: string | null;
}

export type Recovery = Exclude<WatchdogSettings['watchdogAction'], 'report'>;

export type LogForImp = (name: string) => Pick<Log, 'info' | 'warn'>;
