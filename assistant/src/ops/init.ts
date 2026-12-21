import { randomBytes } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { readConfig, type Config, type GoogleConfig } from '../main.ts';
import type { ExecutorConfig } from '../runtime/executor-config.ts';
import { GoogleLocal } from '../connectors/google-local.ts';
import { osKeyProtector, type KeyProtector } from '../secrets/protector.ts';
import { checkConfigPrivacy, prepareDatabase } from '../store/privacy.ts';
import { createPrivateDirectory } from '../store/private-directory.ts';

/** Options for initializing a private assistant server config and optional integrations. */
export type InitOptions = {
  profileId: string;
  storageDir: string;
  configPath?: string;
  databasePath?: string;
  port?: number;
  clientDir?: string;
  notifications?: boolean;
  executor?: ExecutorConfig;
  google?: {
    clientJsonPath?: string;
    clientJson?: string;
    connections?: string[];
    timeZone?: string;
    dailyAt?: string;
  };
  protector?: KeyProtector;
  projects?: {
    filePath: string;
    workspaceRoots: string[];
    rules: Array<{ project: string; repos: string[] }>;
  };
  overwrite?: boolean;
  backup?: boolean;
};

/** Redacted summary returned after initialization; never contains the bearer token. */
export type InitResult = {
  profileId: string;
  configPath: string;
  databasePath: string;
  endpoint: string;
  verified: true;
  startCommand: string;
  clientConfigPath?: string;
  googleClientId?: string;
  projectsConfigPath?: string;
  backupPath?: string;
};

/** Generates a random URL-safe ASCII token matching the server's strict printable-ASCII requirement. */
export function generateToken(): string {
  return randomBytes(32).toString('base64url');
}

function tryBindPort(port: number): Promise<number | null> {
  return new Promise(resolvePort => {
    const server = createServer();
    server.unref();
    server.once('error', () => resolvePort(null));
    server.listen(port, '127.0.0.1', () => {
      const assigned = (server.address() as AddressInfo | null)?.port ?? null;
      server.close(() => resolvePort(assigned));
    });
  });
}

/** Picks an available loopback port on 127.0.0.1, avoiding Windows reserved ephemeral ranges when possible. */
export async function pickFreePort(preferred?: number): Promise<number> {
  if (preferred !== undefined && Number.isInteger(preferred) && preferred >= 1 && preferred <= 65535) {
    const bound = await tryBindPort(preferred);
    if (bound !== null) return bound;
  }
  if (process.platform === 'win32') {
    for (let attempt = 0; attempt < 8; attempt++) {
      const candidate = 18000 + Math.floor(Math.random() * 27000);
      const bound = await tryBindPort(candidate);
      if (bound !== null) return bound;
    }
  }
  const ephemeral = await tryBindPort(0);
  if (ephemeral === null) throw new Error('no_free_port');
  return ephemeral;
}

function ensurePrivateDirChain(targetDir: string): void {
  const absolute = resolve(targetDir);
  if (!existsSync(dirname(absolute))) mkdirSync(dirname(absolute), { recursive: true, mode: 0o700 });
  createPrivateDirectory(absolute);
}

/** Writes a private owner-only file, refusing to overwrite an existing file unless overwrite or backup is requested. */
export function writePrivateFile(
  filePath: string,
  content: string,
  options: { overwrite?: boolean; backup?: boolean } = {},
): { backupPath?: string } {
  if (!isAbsolute(filePath)) throw new TypeError('Private file path must be absolute');
  ensurePrivateDirChain(dirname(filePath));
  let backupPath: string | undefined;
  if (existsSync(filePath)) {
    if (!options.overwrite && !options.backup) throw new Error('config_exists');
    if (options.backup) {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      backupPath = `${filePath}.bak.${stamp}`;
      copyFileSync(filePath, backupPath);
      if (process.platform !== 'win32') chmodSync(backupPath, 0o600);
    }
  }
  writeFileSync(filePath, content, { mode: 0o600 });
  if (process.platform !== 'win32') chmodSync(filePath, 0o600);
  return backupPath ? { backupPath } : {};
}

/** Creates an owner-only assistant configuration, optional client assistant.json, and optional integrations, then verifies privacy and schema. */
export async function initAssistant(options: InitOptions): Promise<InitResult> {
  const profileId = options.profileId.trim();
  if (!profileId) throw new Error('invalid_profile_id');
  if (!isAbsolute(options.storageDir)) throw new Error('invalid_storage_dir');

  const storageDir = resolve(options.storageDir);
  const configPath = resolve(options.configPath ?? join(storageDir, 'assistant-config.json'));
  const databasePath = resolve(options.databasePath ?? join(storageDir, 'tasks.sqlite'));
  if (!isAbsolute(configPath) || !isAbsolute(databasePath)) throw new Error('invalid_config_path');

  ensurePrivateDirChain(storageDir);
  ensurePrivateDirChain(dirname(configPath));
  ensurePrivateDirChain(dirname(databasePath));

  const port = await pickFreePort(options.port);
  const endpoint = `http://127.0.0.1:${port}`;
  const token = generateToken();

  const config: Config = {
    version: 1,
    profileId,
    databasePath,
    endpoint,
    token,
  };

  if (options.notifications !== undefined) config.notifications = { local: options.notifications };
  if (options.executor) config.executor = options.executor;
  if (options.google?.connections && options.google.connections.length > 0) {
    const googleConfig: GoogleConfig = {
      connections: options.google.connections,
      timeZone: options.google.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
      dailyAt: options.google.dailyAt ?? '08:00',
    };
    config.google = googleConfig;
  }

  const { backupPath } = writePrivateFile(configPath, `${JSON.stringify(config, null, 2)}\n`, {
    overwrite: options.overwrite,
    backup: options.backup,
  });

  checkConfigPrivacy(configPath);
  readConfig(configPath);

  let clientConfigPath: string | undefined;
  if (options.clientDir) {
    if (!isAbsolute(options.clientDir)) throw new Error('invalid_client_dir');
    clientConfigPath = join(resolve(options.clientDir), 'assistant.json');
    const clientConfig = { version: 1, profileId, endpoint, token };
    writePrivateFile(clientConfigPath, `${JSON.stringify(clientConfig, null, 2)}\n`, {
      overwrite: options.overwrite,
      backup: options.backup,
    });
  }

  let googleClientId: string | undefined;
  if (options.google?.clientJsonPath || options.google?.clientJson) {
    const rawClientJson = options.google.clientJson ?? readFileSync(options.google.clientJsonPath!, 'utf8');
    const dbDir = dirname(databasePath);
    for (const name of ['vault.sqlite', 'google-gateway.sqlite']) prepareDatabase(join(dbDir, name));
    const local = await GoogleLocal.open({
      databasePath,
      profileId,
      protector: options.protector ?? osKeyProtector(),
    });
    try {
      googleClientId = local.setClient(rawClientJson).clientId;
    } finally {
      local.close();
    }
  }

  let projectsConfigPath: string | undefined;
  if (options.projects && (options.projects.workspaceRoots.length > 0 || options.projects.rules.length > 0)) {
    projectsConfigPath = resolve(options.projects.filePath);
    const registry = {
      version: 1 as const,
      workspaceRoots: options.projects.workspaceRoots,
      projects: options.projects.rules,
    };
    writePrivateFile(projectsConfigPath, `${JSON.stringify(registry, null, 2)}\n`, {
      overwrite: true,
      backup: options.backup,
    });
  }

  return {
    profileId,
    configPath,
    databasePath,
    endpoint,
    verified: true,
    startCommand: `node assistant/scripts/start.mjs --config "${configPath}" --web`,
    ...(clientConfigPath ? { clientConfigPath } : {}),
    ...(googleClientId ? { googleClientId } : {}),
    ...(projectsConfigPath ? { projectsConfigPath } : {}),
    ...(backupPath ? { backupPath } : {}),
  };
}
