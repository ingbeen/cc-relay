import { reasonOf } from '../accounts/reason';
import type { Registry } from '../accounts/registry';
import type { Vault } from '../accounts/vault';
import type { AnthropicApi } from '../anthropic/oauth';
import { fetchAccountUuid } from '../anthropic/profile';
import { type FileReplacer, type OauthAccount, readOauthAccount, writeOauthAccount } from '../claude/config';
import { parseCredential, withAccountOf } from '../claude/credential';
import type { Keychain } from '../claude/keychain';
import { type LockTiming, withLocks } from '../claude/locks';
import type { ClaudePlaces } from '../claude/paths';
import { NotLeading } from './leader';
import type { StateDir } from './stateDir';

const LOCK = 'swap.lock';

export type SwapResult =
  | { readonly kind: 'swapped'; readonly from: string; readonly at: number }
  | { readonly kind: 'refused' | 'unregistered' | 'failed' | 'notRestored' | 'mixed'; readonly reason: string };

export interface SwapperParts {
  readonly state: StateDir;
  readonly keychain: Pick<Keychain, 'read' | 'writeLiveLogin'>;
  readonly places: ClaudePlaces;
  readonly vault: Pick<Vault, 'read' | 'holding'>;
  readonly registry: Pick<Registry, 'read' | 'change'>;
  readonly api: AnthropicApi;
  readonly mustLead: () => Promise<void>;
  readonly now: () => number;
  readonly timing: LockTiming;
  readonly replacer: FileReplacer;
}

interface Confirmed {
  readonly accessToken: string;
  readonly uuid: string;
}

interface Login {
  readonly raw: string;
  readonly account: OauthAccount;
}

const TOKEN_CHANGED = Symbol('토큰이 바뀜');
const MIXED = '로그인이 섞였을 수 있습니다 — `/login` 으로 다시 로그인하세요';
const NOT_LISTED = '지금 계정이 등록돼 있지 않아 자동 교체를 못 합니다. 계정 추가로 등록하세요';

export class Swapper {
  private confirmed: Confirmed | undefined;

  constructor(private readonly parts: SwapperParts) {}

  async confirmLiveAccount(): Promise<Confirmed | { readonly reason: string }> {
    const { api, mustLead } = this.parts;
    let accessToken: string;
    try {
      accessToken = parseCredential(await this.readRaw()).login.accessToken;
    } catch (error) {
      return { reason: reasonOf(error, '지금 로그인을 읽지 못했습니다') };
    }
    if (this.confirmed?.accessToken === accessToken) return this.confirmed;
    await mustLead();
    const answer = await fetchAccountUuid(api, accessToken);
    if (!answer.ok) return { reason: `지금 계정을 확인하지 못했습니다 — ${answer.failure.reason}` };
    this.confirmed = { accessToken, uuid: answer.value };
    return this.confirmed;
  }

  async swapTo(uuid: string): Promise<SwapResult> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const live = await this.confirmLiveAccount();
      if ('reason' in live) return { kind: 'refused', reason: live.reason };
      const result = await this.exchangeLocked(live, uuid);
      if (result !== TOKEN_CHANGED) return result;
    }
    return { kind: 'failed', reason: '바꾸는 사이 지금 로그인의 토큰이 두 번 바뀌었습니다' };
  }

  private async exchangeLocked(live: Confirmed, to: string): Promise<SwapResult | typeof TOKEN_CHANGED> {
    const { state, vault, places, mustLead, timing } = this.parts;
    const exchange = async (keep: Vault['write']): Promise<SwapResult | typeof TOKEN_CHANGED> => {
      await mustLead();
      return this.exchange(live, to, keep);
    };
    try {
      return await state.withLock(
        LOCK,
        () => vault.holding([...new Set([live.uuid, to])], keep => withLocks(places.locksInOrder, () => exchange(keep), timing)),
        timing,
      );
    } catch (error) {
      if (error instanceof NotLeading) throw error;
      return { kind: 'failed', reason: reasonOf(error, '교체를 마치지 못했습니다') };
    }
  }

  private async exchange(live: Confirmed, to: string, keep: Vault['write']): Promise<SwapResult | typeof TOKEN_CHANGED> {
    const { places, vault, registry, now } = this.parts;
    const before: Login = { raw: await this.readRaw(), account: await readOauthAccount(places.configFile) };
    const current = parseCredential(before.raw);
    if (current.login.accessToken !== live.accessToken) return TOKEN_CHANGED;
    if (before.account.accountUuid !== live.uuid) return { kind: 'mixed', reason: MIXED };
    if (live.uuid === to) return { kind: 'refused', reason: '이미 그 계정입니다' };

    const { accounts } = await registry.read();
    if (!accounts.some(({ uuid }) => uuid === live.uuid)) return { kind: 'unregistered', reason: NOT_LISTED };
    const next = await vault.read(to);
    const account = accounts.find(({ uuid }) => uuid === to);
    if (next === undefined || account === undefined || account.isPaused || account.needsLogin) {
      return { kind: 'refused', reason: '바꿀 계정을 지금은 쓸 수 없습니다 — 보류 · 재로그인 필요 · 삭제를 확인하세요' };
    }
    await keep(live.uuid, current);
    await registry.change(live.uuid, { oauthAccount: before.account, needsLogin: false });
    try {
      await this.put({ raw: withAccountOf(current, next), account: account.oauthAccount });
      return { kind: 'swapped', from: live.uuid, at: now() };
    } catch (error) {
      const reason = reasonOf(error, '새 로그인을 쓰지 못했습니다');
      const isRestored = await this.restore(before);
      return isRestored ? { kind: 'failed', reason: `${reason} — 원래 계정으로 되돌렸습니다` } : { kind: 'notRestored', reason: MIXED };
    }
  }

  private async readRaw(): Promise<string> {
    const { keychain, places } = this.parts;
    return (await keychain.read(places.credentialService, places.credentialAccount)) ?? '';
  }

  private async put(login: Login): Promise<void> {
    const { keychain, places, replacer } = this.parts;
    await keychain.writeLiveLogin(places.credentialService, places.credentialAccount, login.raw);
    await writeOauthAccount(places.configFile, login.account, replacer);
    if (!(await this.holds(login))) throw new Error('새 로그인이 확인되지 않았습니다');
  }

  private async restore(before: Login): Promise<boolean> {
    const { keychain, places, replacer } = this.parts;
    const isRawKept = async (): Promise<boolean> => (await this.readRaw()) === before.raw;
    const isAccountKept = async (): Promise<boolean> => isSame(await readOauthAccount(places.configFile), before.account);
    if (!(await isRawKept().catch(() => false))) {
      await keychain.writeLiveLogin(places.credentialService, places.credentialAccount, before.raw).catch(() => undefined);
    }
    if (!(await isAccountKept().catch(() => false))) {
      await writeOauthAccount(places.configFile, before.account, replacer).catch(() => undefined);
    }
    return this.holds(before).catch(() => false);
  }

  private async holds({ raw, account }: Login): Promise<boolean> {
    return (await this.readRaw()) === raw && isSame(await readOauthAccount(this.parts.places.configFile), account);
  }
}

function isSame(one: OauthAccount, other: OauthAccount): boolean {
  return JSON.stringify(one) === JSON.stringify(other);
}
