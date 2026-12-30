import { constants, closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { validExecutorConfig, type ExecutorConfig } from './runtime/executor-config.ts';
import { record } from './record.ts';

/** What the scripts beside the service need from its configuration; the service itself judges every block of the file. */
export type Config = { profileId: string; databasePath: string; endpoint: string; token: string; executor?: ExecutorConfig; routines?: boolean };

export function readConfig(path: string): Config {
  if (!isAbsolute(path)) throw new Error('Invalid configuration path');
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  const data = Buffer.alloc(8193);
  let count = 0;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('Invalid configuration file');
    for (let n; count < data.length && (n = readSync(fd, data, count, data.length - count, null)); count += n);
  } finally { closeSync(fd); }
  if (count > 8192) throw new Error('Invalid configuration');
  const value: unknown = JSON.parse(data.toString('utf8', 0, count));
  if (!record(value)) throw new Error('Invalid configuration');
  const { profileId, databasePath, endpoint, token, executor, routines } = value;
  if (typeof profileId !== 'string' || !profileId.trim() || typeof databasePath !== 'string' || !isAbsolute(databasePath) || typeof token !== 'string' || !token
      || typeof endpoint !== 'string' || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(endpoint) || (executor !== undefined && !validExecutorConfig(executor)) || (routines !== undefined && typeof routines !== 'boolean')) throw new Error('Invalid configuration');
  return { profileId, databasePath, endpoint, token, ...(executor ? { executor } : {}), ...(routines === undefined ? {} : { routines }) };
}
