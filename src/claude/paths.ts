import { createHash } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export const CLAUDE_EXTENSION = 'anthropic.claude-code';
const LIVE_SERVICE = 'Claude Code-credentials';
const CREDENTIAL_STALE_MS = 60_000;
const FILE_STALE_MS = 10_000;
const LOGIN_OVERRIDES = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR',
  'CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR',
  'CLAUDE_SECURESTORAGE_CONFIG_DIR',
  'CLAUDE_CODE_OAUTH_REFRESH_TOKEN',
  'CLAUDE_CODE_OAUTH_SCOPES',
];

export const LOCK_NAMES = {
  refresh: '.oauth_refresh.lock',
  storageWrite: '.storage-write.lock',
} as const;

export interface LockPlace {
  readonly dir: string;
  readonly staleMs: number;
}

export interface ClaudePlaces {
  readonly configDir?: string;
  readonly configHome: string;
  readonly configFile: string;
  readonly credentialService: string;
  readonly credentialAccount: string;
  readonly locksInOrder: readonly LockPlace[];
}

export interface SignInLaunch {
  readonly file: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
}

export function signInLaunch(binary: string, configDir: string, env: NodeJS.ProcessEnv): SignInLaunch {
  const inherited = Object.entries(env).filter(
    (entry): entry is [string, string] => entry[1] !== undefined && !LOGIN_OVERRIDES.includes(entry[0]),
  );
  return {
    file: binary,
    args: ['auth', 'login'],
    cwd: configDir,
    env: {
      ...Object.fromEntries(inherited),
      CLAUDE_CONFIG_DIR: configDir,
      ANTHROPIC_CONFIG_DIR: path.join(configDir, 'anthropic'),
      BROWSER: 'true',
    },
  };
}

export function serviceForConfigDir(configDir: string): string {
  const digest = createHash('sha256').update(configDir.normalize('NFC'), 'utf8').digest('hex');
  return `${LIVE_SERVICE}-${digest.slice(0, 8)}`;
}

export function terminalLink(home: string): string {
  return path.join(home, '.local', 'bin', 'claude');
}

function chooseConfigFile(older: string, current: string): string {
  const stats = statSync(older, { throwIfNoEntry: false });
  if (stats === undefined || !stats.isFile()) return current;
  const isWritable = (stats.mode & 0o222) !== 0;
  return stats.size > 0 || (isWritable && !existsSync(current)) ? older : current;
}

export function claudePlaces(env: NodeJS.ProcessEnv, home: string): ClaudePlaces {
  const configDir = env['CLAUDE_CONFIG_DIR'] || undefined;
  const configHome = path.resolve(configDir ?? path.join(home, '.claude'));
  const configFile = chooseConfigFile(
    path.join(configHome, '.config.json'),
    path.join(configDir === undefined ? home : configHome, '.claude.json'),
  );
  return {
    configDir,
    configHome,
    configFile,
    credentialService: configDir === undefined ? LIVE_SERVICE : serviceForConfigDir(configDir),
    credentialAccount: env['USER'] || os.userInfo().username,
    locksInOrder: [
      { dir: path.join(configHome, LOCK_NAMES.refresh), staleMs: CREDENTIAL_STALE_MS },
      { dir: `${configHome}.lock`, staleMs: CREDENTIAL_STALE_MS },
      { dir: path.join(configHome, LOCK_NAMES.storageWrite), staleMs: FILE_STALE_MS },
      { dir: `${configFile}.lock`, staleMs: FILE_STALE_MS },
    ],
  };
}

export function placesInConfigDir(configDir: string, env: NodeJS.ProcessEnv): ClaudePlaces {
  return claudePlaces({ ...env, CLAUDE_CONFIG_DIR: configDir }, configDir);
}
