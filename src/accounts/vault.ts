import { setTimeout as sleep } from 'node:timers/promises';
import type { RefreshResult } from '../anthropic/oauth';
import { ConfigError } from '../claude/config';
import {
  accountPart,
  type ClaudeLogin,
  type Credential,
  CredentialFormatError,
  parseCredential,
  serializeCredential,
  withLogin,
} from '../claude/credential';
import { type Keychain, KeychainError } from '../claude/keychain';
import { LOCK_TIMING, LockTimeout, type LockTiming } from '../claude/locks';
import type { StateDir } from '../engine/stateDir';

const SERVICE = 'cc-relay';
const KEEP_RETRY_MS: readonly number[] = [200, 1_000, 3_000];

export type RenewResult =
  | { readonly kind: 'renewed'; readonly credential: Credential }
  | { readonly kind: 'needsLogin'; readonly reason: string }
  | { readonly kind: 'failed'; readonly reason: string };

export interface VaultParts {
  readonly keychain: Pick<Keychain, 'read' | 'write' | 'remove'>;
  readonly state: StateDir;
  readonly refresh: (login: ClaudeLogin) => Promise<RefreshResult>;
  readonly liveAccount: () => Promise<string>;
  readonly isLiveLogin: (words: readonly string[]) => Promise<boolean>;
  readonly timing?: LockTiming;
  readonly keepRetryMs?: readonly number[];
}

export class Vault {
  constructor(private readonly parts: VaultParts) {}

  async read(uuid: string): Promise<Credential | undefined> {
    const raw = await this.parts.keychain.read(SERVICE, uuid);
    return raw === undefined ? undefined : parseCredential(raw);
  }

  async write(uuid: string, credential: Credential): Promise<void> {
    await this.withGate(uuid, () => this.writeInGate(uuid, credential));
  }

  async holding<T>(uuids: readonly string[], body: (write: Vault['write']) => Promise<T>): Promise<T> {
    const [first, ...rest] = uuids;
    if (first === undefined) return body((uuid, credential) => this.writeInGate(uuid, credential));
    return this.withGate(first, () => this.holding(rest, body));
  }

  async remove(uuid: string): Promise<void> {
    await this.withGate(uuid, () => this.parts.keychain.remove(SERVICE, uuid));
  }

  async renew(uuid: string, rejectedAccessToken: string): Promise<RenewResult> {
    try {
      return await this.withGate(uuid, () => this.renewInGate(uuid, rejectedAccessToken));
    } catch (error) {
      if (error instanceof CredentialFormatError) return { kind: 'needsLogin', reason: error.message };
      const isKnown = error instanceof LockTimeout || error instanceof KeychainError || error instanceof ConfigError;
      if (isKnown) return { kind: 'failed', reason: error.message };
      throw error;
    }
  }

  private withGate<T>(uuid: string, body: () => Promise<T>): Promise<T> {
    return this.parts.state.withLock(`refresh-${uuid}.lock`, body, this.parts.timing ?? LOCK_TIMING);
  }

  private async writeInGate(uuid: string, credential: Credential): Promise<void> {
    await this.parts.keychain.write(SERVICE, uuid, serializeCredential(accountPart(credential)));
  }

  private async renewInGate(uuid: string, rejectedAccessToken: string): Promise<RenewResult> {
    if ((await this.parts.liveAccount()) === uuid) {
      return { kind: 'failed', reason: '지금 쓰는 계정의 토큰은 Claude Code 가 갱신합니다' };
    }
    const kept = await this.read(uuid);
    if (kept === undefined) return { kind: 'needsLogin', reason: '보관한 로그인이 없습니다' };
    if (kept.login.accessToken !== rejectedAccessToken) return { kind: 'renewed', credential: kept };
    if (await this.parts.isLiveLogin([kept.login.refreshToken, uuid])) {
      return { kind: 'failed', reason: '로그인이 섞였을 수 있어 갱신하지 않습니다 — /login 으로 다시 로그인하세요' };
    }

    const answer = await this.parts.refresh(kept.login);
    if (answer.kind === 'failed') return answer;
    if (answer.kind === 'rejected') return { kind: 'needsLogin', reason: '서버가 보관한 로그인을 받지 않습니다' };
    const next = withLogin(kept, answer.login);
    const isKept = await this.keepSuccessor(uuid, next);
    return isKept
      ? { kind: 'renewed', credential: next }
      : { kind: 'needsLogin', reason: '갱신한 로그인을 키체인에 보관하지 못했습니다' };
  }

  private async keepSuccessor(uuid: string, next: Credential): Promise<boolean> {
    for (const waitMs of [0, ...(this.parts.keepRetryMs ?? KEEP_RETRY_MS)]) {
      await sleep(waitMs);
      try {
        await this.writeInGate(uuid, next);
        return true;
      } catch {
        continue;
      }
    }
    return false;
  }
}
