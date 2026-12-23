import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { type OauthAccount, readOauthAccount } from '../claude/config';
import { type Credential, CredentialFormatError, parseCredential } from '../claude/credential';
import { type Keychain, KeychainError } from '../claude/keychain';
import { LOCK_TIMING, LockTimeout, type LockTiming } from '../claude/locks';
import { placesInConfigDir, type SignInLaunch, signInLaunch } from '../claude/paths';
import type { StateDir } from '../engine/stateDir';
import { reasonOf } from './reason';
import type { Registry } from './registry';
import type { Vault } from './vault';

const FOLDER = 'signin';
const LOCK = 'signin.lock';
const ONE_AT_A_TIME: LockTiming = { ...LOCK_TIMING, waitMs: 1_000 };

export type SignInResult =
  | { readonly kind: 'added' | 'renewed'; readonly uuid: string }
  | { readonly kind: 'cancelled' }
  | { readonly kind: 'failed'; readonly reason: string };

export interface SignInParts {
  readonly state: StateDir;
  readonly keychain: Pick<Keychain, 'read' | 'remove'>;
  readonly vault: Pick<Vault, 'write'>;
  readonly registry: Pick<Registry, 'recordLogin'>;
  readonly env: NodeJS.ProcessEnv;
  readonly timing?: LockTiming;
}

export type RunInTerminal = (launch: SignInLaunch) => Promise<number | undefined>;

async function discard(parts: SignInParts, configDir: string): Promise<void> {
  const { credentialService, credentialAccount } = placesInConfigDir(configDir, parts.env);
  await parts.keychain.remove(credentialService, credentialAccount);
  await fs.rm(configDir, { recursive: true, force: true });
}

async function readSignedIn(parts: SignInParts, configDir: string): Promise<{ account: OauthAccount; credential: Credential }> {
  const places = placesInConfigDir(configDir, parts.env);
  const account = await readOauthAccount(places.configFile);
  const raw = await parts.keychain.read(places.credentialService, places.credentialAccount);
  if (raw === undefined) throw new CredentialFormatError('로그인이 끝났지만 구독 계정의 로그인이 저장되지 않았습니다');
  return { account, credential: parseCredential(raw) };
}

async function signInOnce(parts: SignInParts, binary: string, run: RunInTerminal): Promise<SignInResult> {
  const configDir = parts.state.pathOf(FOLDER, randomUUID());
  await parts.state.makeDir(configDir);
  try {
    if ((await run(signInLaunch(binary, configDir, parts.env))) !== 0) return { kind: 'cancelled' };
    const { account, credential } = await readSignedIn(parts, configDir);
    const plan = credential.login.subscriptionType;
    await parts.vault.write(account.accountUuid, credential);
    const kind = await parts.registry.recordLogin(account, typeof plan === 'string' && plan !== '' ? plan : 'unknown');
    return { kind, uuid: account.accountUuid };
  } finally {
    await discard(parts, configDir).catch(() => undefined);
  }
}

export async function signIn(parts: SignInParts, binary: string, run: RunInTerminal): Promise<SignInResult> {
  let hasStarted = false;
  const body = async (): Promise<SignInResult> => {
    hasStarted = true;
    return signInOnce(parts, binary, run);
  };
  try {
    return await parts.state.withLock(LOCK, body, parts.timing ?? ONE_AT_A_TIME);
  } catch (error) {
    if (!hasStarted && error instanceof LockTimeout) {
      return { kind: 'failed', reason: '다른 로그인이 진행 중입니다 — 그 터미널을 끝내거나 닫은 뒤 다시 하세요' };
    }
    return { kind: 'failed', reason: reasonOf(error, '로그인을 가져오지 못했습니다') };
  }
}

export async function discardLeftSignIns(parts: SignInParts): Promise<void> {
  const discardAll = async (): Promise<void> => {
    const root = parts.state.pathOf(FOLDER);
    const names = await fs.readdir(root).catch(() => []);
    for (const name of names) await discard(parts, path.join(root, name));
  };
  try {
    await parts.state.withLock(LOCK, discardAll, parts.timing ?? ONE_AT_A_TIME);
  } catch (error) {
    if (!(error instanceof LockTimeout || error instanceof KeychainError)) throw error;
  }
}
