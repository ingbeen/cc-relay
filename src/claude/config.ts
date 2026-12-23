import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';

export interface OauthAccount {
  readonly accountUuid: string;
  readonly emailAddress: string;
  readonly [key: string]: unknown;
}

export class ConfigError extends Error {
  constructor(what: string) {
    super(what);
    this.name = 'ConfigError';
  }
}

interface ConfigFile {
  readonly text: string;
  readonly mode: number;
  readonly fields: Record<string, unknown>;
  readonly account: OauthAccount;
}

export interface FileReplacer {
  replace(file: string, text: string, mode: number): Promise<void>;
}

export const atomicReplacer: FileReplacer = {
  async replace(file, text, mode) {
    const temporary = `${file}.tmp.${process.pid}.${randomUUID()}`;
    try {
      const handle = await fs.open(temporary, 'wx', mode);
      try {
        await handle.writeFile(text, 'utf8');
        await handle.chmod(mode);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await fs.rename(temporary, file);
    } catch (error) {
      await fs.rm(temporary, { force: true });
      throw error;
    }
  },
};

function isAccount(value: unknown): value is OauthAccount {
  if (typeof value !== 'object' || value === null) return false;
  const { accountUuid, emailAddress } = value as Record<string, unknown>;
  return typeof accountUuid === 'string' && accountUuid !== '' && typeof emailAddress === 'string' && emailAddress !== '';
}

async function load(file: string): Promise<ConfigFile> {
  const stats = await fs.lstat(file).catch(() => undefined);
  if (stats === undefined) throw new ConfigError('설정 파일을 찾지 못했습니다');
  if (!stats.isFile()) throw new ConfigError('설정 파일이 일반 파일이 아닙니다');
  const text = await fs.readFile(file, 'utf8').catch(() => {
    throw new ConfigError('설정 파일을 읽지 못했습니다');
  });
  let fields: unknown;
  try {
    fields = JSON.parse(text);
  } catch {
    throw new ConfigError('설정 파일이 JSON 이 아닙니다');
  }
  const account = (fields as Record<string, unknown> | null)?.['oauthAccount'];
  if (!isAccount(account)) throw new ConfigError('설정 파일의 oauthAccount 에 accountUuid · emailAddress 가 없습니다');
  return { text, mode: stats.mode & 0o777, fields: fields as Record<string, unknown>, account };
}

export async function readOauthAccount(file: string): Promise<OauthAccount> {
  return (await load(file)).account;
}

export function accountWatcher(file: string): () => Promise<string | undefined> {
  let seenAt: number | undefined;
  let uuid: string | undefined;
  return async () => {
    const changedAt = (await fs.stat(file).catch(() => undefined))?.mtimeMs;
    if (changedAt === undefined || changedAt === seenAt) return uuid;
    const account = await readOauthAccount(file).catch(() => undefined);
    if (account === undefined) return uuid;
    seenAt = changedAt;
    uuid = account.accountUuid;
    return uuid;
  };
}

export async function writeOauthAccount(
  file: string,
  account: OauthAccount,
  replacer: FileReplacer = atomicReplacer,
): Promise<void> {
  const before = await load(file);
  const indent = /^\{\r?\n([ \t]+)/.exec(before.text)?.[1];
  const ending = /\s*$/.exec(before.text)?.[0] ?? '';
  const text = JSON.stringify({ ...before.fields, oauthAccount: account }, null, indent) + ending;
  try {
    await replacer.replace(file, text, before.mode);
  } catch {
    throw new ConfigError('설정 파일에 쓰지 못했습니다');
  }
  if ((await load(file)).text !== text) throw new ConfigError('설정 파일에 쓴 값이 확인되지 않았습니다');
}
