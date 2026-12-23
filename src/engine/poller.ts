import type { Registry } from '../accounts/registry';
import { reasonOf } from '../accounts/reason';
import type { Vault } from '../accounts/vault';
import type { AnthropicApi, ApiFailure, ApiResult } from '../anthropic/oauth';
import { fetchUsage, type Usage } from '../anthropic/usage';
import { CredentialFormatError, parseCredential } from '../claude/credential';
import type { Keychain } from '../claude/keychain';
import type { ClaudePlaces } from '../claude/paths';
import type { Reading, StateFile } from './engineState';

export const REUSE_MS = 60_000;
const LONG_FAILURE_MS = 30 * 60_000;

export interface PollerParts {
  readonly file: StateFile;
  readonly api: AnthropicApi;
  readonly keychain: Pick<Keychain, 'read'>;
  readonly places: ClaudePlaces;
  readonly vault: Pick<Vault, 'read' | 'renew'>;
  readonly registry: Pick<Registry, 'change'>;
  readonly mustLead: () => Promise<void>;
  readonly now: () => number;
}

const failed = (kind: ApiFailure['kind'], reason: string): ApiResult<Usage> => ({ ok: false, failure: { kind, reason } });

export function usageIn(reading: Reading | undefined): Usage | undefined {
  return reading?.failure === undefined ? reading?.usage : undefined;
}

export function areAllFailingLong(readings: readonly (Reading | undefined)[], now: number): boolean {
  const isLong = (reading: Reading | undefined): boolean =>
    reading?.failure !== undefined && now - reading.failure.since >= LONG_FAILURE_MS;
  return readings.length > 0 && readings.every(isLong);
}

export class Poller {
  private live: Reading | undefined;

  constructor(private readonly parts: PollerParts) {}

  async refresh(uuids: readonly string[], maxAgeMs: number = REUSE_MS): Promise<void> {
    const { readings } = this.parts.file.data;
    const due = uuids.filter(uuid => !this.isRecent(readings[uuid], maxAgeMs));
    await Promise.all(
      due.map(async uuid => {
        readings[uuid] = this.next(readings[uuid], await this.askKept(uuid));
      }),
    );
  }

  async readLive(notBefore: number): Promise<Reading> {
    const maxAgeMs = (this.live?.triedAt ?? 0) >= notBefore ? REUSE_MS : 0;
    if (this.live !== undefined && this.isRecent(this.live, maxAgeMs)) return this.live;
    this.live = this.next(this.live, await this.askLive());
    return this.live;
  }

  forgetLive(): void {
    this.live = undefined;
  }

  private isRecent(reading: Reading | undefined, maxAgeMs: number): boolean {
    if (reading === undefined) return false;
    const now = this.parts.now();
    return now - reading.triedAt < maxAgeMs || now < (reading.failure?.retryAt ?? 0);
  }

  private next(before: Reading | undefined, answer: ApiResult<Usage>): Reading {
    const now = this.parts.now();
    if (answer.ok) return { usage: answer.value, at: now, triedAt: now };
    const { kind, reason, retryAfterMs } = answer.failure;
    const since = before?.failure?.since ?? now;
    const retryAt = retryAfterMs === undefined ? undefined : now + retryAfterMs;
    return { usage: before?.usage, at: before?.at, triedAt: now, failure: { kind, reason, since, retryAt } };
  }

  private async askKept(uuid: string): Promise<ApiResult<Usage>> {
    const { api, vault, mustLead } = this.parts;
    await mustLead();
    let accessToken: string;
    try {
      const kept = await vault.read(uuid);
      if (kept === undefined) return await this.loseLogin(uuid, '보관한 로그인이 없습니다');
      accessToken = kept.login.accessToken;
    } catch (error) {
      if (error instanceof CredentialFormatError) return this.loseLogin(uuid, error.message);
      return failed('unavailable', reasonOf(error, '보관한 로그인을 읽지 못했습니다'));
    }
    const first = await fetchUsage(api, accessToken);
    if (first.ok || first.failure.kind !== 'unauthorized') return first;
    await mustLead();
    const renewal = await vault.renew(uuid, accessToken);
    if (renewal.kind === 'needsLogin') return this.loseLogin(uuid, renewal.reason);
    if (renewal.kind === 'failed') return failed('unavailable', renewal.reason);
    return fetchUsage(api, renewal.credential.login.accessToken);
  }

  private async loseLogin(uuid: string, reason: string): Promise<ApiResult<Usage>> {
    await this.parts.registry.change(uuid, { needsLogin: true });
    return failed('unauthorized', reason);
  }

  private async askLive(): Promise<ApiResult<Usage>> {
    const { api, keychain, places, mustLead } = this.parts;
    await mustLead();
    try {
      const raw = await keychain.read(places.credentialService, places.credentialAccount);
      if (raw === undefined) return failed('unavailable', '키체인에 로그인 항목이 없습니다');
      return await fetchUsage(api, parseCredential(raw).login.accessToken);
    } catch (error) {
      return failed('unavailable', reasonOf(error, '지금 로그인을 읽지 못했습니다'));
    }
  }
}
