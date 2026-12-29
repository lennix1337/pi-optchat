import { constants } from 'node:fs';
import { open, readlink, realpath, stat, type FileHandle } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, isAbsolute, join, sep } from 'node:path';
import { scrubSecrets } from './secret-scrub.ts';

/** Default maximum outbound file size accepted by messaging bridges (50 MiB). */
export const DEFAULT_MAX_OUTBOUND_FILE_BYTES = 50 * 1024 * 1024;

const SECRET_NAME = /(?:^|[\\/])(?:\.env(?:\.[^\\/]*)?|\.npmrc|\.netrc|\.pgpass|\.pypirc|\.htpasswd|\.git-credentials|\.git[\\/]config|\.(?:bash|zsh)?(?:rc|_profile)|\.profile|shadow|\.s3cfg|\.boto|\.terraformrc|\.vault-token|wallet\.dat|\.[a-z]*_history|kubeconfig[^\\/]*|auth\.json|[^\\/]*(?:credential|secret|token|service[-_]?account|password|passwd)[^\\/]*|id_(?:rsa|dsa|ecdsa|ed25519)[^\\/]*|[^\\/]*\.(?:pem|key|p12|pfx|jks|keystore|kdbx|ppk|gpg|p8|keytab|ovpn|tfstate(?:\.backup)?|db|sqlite3?))$/i;
const SECRET_DIR = /(?:^|[\\/])(?:\.ssh|\.gnupg|\.aws|\.azure|\.kube|\.docker|\.password-store|\.config[\\/](?:gcloud|gh))[\\/]/i;
const GENERATED_ROOTS = ['projetos', 'scratch', 'Downloads', 'Documents'];

/** Canonical refusal codes thrown when an outbound file fails security validation. */
export type OutboundFileRefusalCode =
  | 'file_path_not_absolute'
  | 'file_not_found'
  | 'file_outside_generated_folders'
  | 'file_is_credential'
  | 'file_changed'
  | 'file_not_regular'
  | 'file_size_not_allowed'
  | 'file_has_secret';

/** Validated outbound file metadata and exact verified bytes ready for upload. */
export type ValidatedOutboundFileContent = { path: string; name: string; bytes: Buffer };

/** Options customizing outbound file validation bounds and allowed root folders. */
export type OutboundFileGuardOptions = { maxBytes?: number; allowedRoots?: readonly string[] };

/** Typed error thrown when an outbound file is refused by `readValidatedOutboundFile`. */
export class OutboundFileError extends Error {
  readonly code: OutboundFileRefusalCode;
  readonly size?: number;
  readonly maxBytes?: number;
  constructor(code: OutboundFileRefusalCode, details?: { size?: number; maxBytes?: number }) {
    super(code);
    this.name = 'OutboundFileError';
    this.code = code;
    this.size = details?.size;
    this.maxBytes = details?.maxBytes;
  }
}

const secretPath = (path: string) => SECRET_NAME.test(path) || SECRET_DIR.test(path);

async function generatedRoots(extraRoots?: readonly string[]): Promise<string[]> {
  const candidates = extraRoots
    ? [...extraRoots]
    : [tmpdir(), '/tmp', '/var/tmp', ...GENERATED_ROOTS.map(folder => join(homedir(), folder))];
  const resolved = await Promise.all(candidates.map(async root => {
    try { return await realpath(root); } catch { return undefined; }
  }));
  return resolved.filter((root): root is string => root !== undefined);
}

async function inGeneratedFolder(real: string, extraRoots?: readonly string[]): Promise<boolean> {
  return (await generatedRoots(extraRoots)).some(root => real.startsWith(root + sep));
}

async function openedPath(fd: number): Promise<string | undefined> {
  try { return await readlink(`/proc/self/fd/${fd}`); } catch { return undefined; }
}

/** Verifies that an opened file descriptor still refers to the validated real path. */
export async function openedFileIsValidated(
  fd: number,
  real: string,
  info: { dev: number | bigint; ino: number | bigint },
): Promise<boolean> {
  const opened = await openedPath(fd);
  if (opened !== undefined) return opened === real;
  try {
    const validated = await stat(real);
    return validated.dev === info.dev && validated.ino === info.ino;
  } catch { return false; }
}

/** Validates a local file before outbound delivery and returns its resolved path, filename, and verified bytes. */
export async function readValidatedOutboundFile(
  filePath: string,
  options: OutboundFileGuardOptions = {},
): Promise<ValidatedOutboundFileContent> {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_OUTBOUND_FILE_BYTES;
  if (!isAbsolute(filePath)) throw new OutboundFileError('file_path_not_absolute');
  let real: string;
  try { real = await realpath(filePath); } catch { throw new OutboundFileError('file_not_found'); }
  if (!await inGeneratedFolder(real, options.allowedRoots)) {
    throw new OutboundFileError('file_outside_generated_folders');
  }
  if (secretPath(filePath) || secretPath(real)) {
    throw new OutboundFileError('file_is_credential');
  }
  let handle: FileHandle;
  try {
    handle = await open(real, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch (error) {
    throw new OutboundFileError((error as NodeJS.ErrnoException).code === 'ELOOP' ? 'file_changed' : 'file_not_found');
  }
  let bytes: Buffer;
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new OutboundFileError('file_not_regular');
    if (!await openedFileIsValidated(handle.fd, real, info)) throw new OutboundFileError('file_changed');
    if (info.size === 0 || info.size > maxBytes) {
      throw new OutboundFileError('file_size_not_allowed', { size: info.size, maxBytes });
    }
    bytes = await handle.readFile();
  } finally {
    await handle.close();
  }
  const text = bytes.toString('latin1');
  const scrubbed = scrubSecrets(text, bytes.includes(0) ? { skipEntropy: true } : undefined);
  if (scrubbed !== text) throw new OutboundFileError('file_has_secret');
  return { path: real, name: basename(filePath), bytes };
}
