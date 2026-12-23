import type { OauthAccount } from '../claude/config';
import { LOCK_TIMING, type LockTiming } from '../claude/locks';
import type { StateDir } from '../engine/stateDir';

const FILE = 'accounts.json';
const LOCK = 'accounts.lock';

export interface Thresholds {
  readonly fiveHour: number;
  readonly sevenDay: number;
}

export interface Settings {
  readonly thresholds: Thresholds;
  readonly handoffPercent: number;
  readonly pollMinutes: number;
}

export interface Account {
  readonly uuid: string;
  readonly alias?: string;
  readonly plan: string;
  readonly order: number;
  readonly isPaused: boolean;
  readonly needsLogin: boolean;
  readonly thresholds: Partial<Thresholds>;
  readonly oauthAccount: OauthAccount;
}

export interface AccountBook {
  readonly settings: Settings;
  readonly accounts: readonly Account[];
}

export type AccountChange = Partial<Omit<Account, 'uuid'>>;

export class RegistryError extends Error {
  constructor(what: string) {
    super(what);
    this.name = 'RegistryError';
  }
}

const EMPTY_BOOK: AccountBook = {
  settings: { thresholds: { fiveHour: 95, sevenDay: 95 }, handoffPercent: 50, pollMinutes: 10 },
  accounts: [],
};

export function displayName({ alias, oauthAccount }: Account): string {
  return alias ?? oauthAccount.emailAddress.replace(/@.*$/, '');
}

export function thresholdsOf({ thresholds }: Account, { thresholds: defaults }: Settings): Thresholds {
  return { fiveHour: thresholds.fiveHour ?? defaults.fiveHour, sevenDay: thresholds.sevenDay ?? defaults.sevenDay };
}

function firstOrder(plan: string): number {
  return plan === 'max' ? 1 : 2;
}

const isPercent = (value: unknown): boolean => typeof value === 'number' && value >= 1 && value <= 100;
const isPositive = (value: unknown): boolean => typeof value === 'number' && Number.isFinite(value) && value >= 1;
const isText = (value: unknown): boolean => typeof value === 'string' && value.trim() !== '';
const isFlag = (value: unknown): boolean => typeof value === 'boolean';
const isObject = (value: unknown): boolean => typeof value === 'object' && value !== null && !Array.isArray(value);

function badFieldsOfAccount(account: Account): string[] {
  const { uuid, alias, plan, order, isPaused, needsLogin, thresholds, oauthAccount } = account;
  const checks: Readonly<Record<string, boolean>> = {
    uuid: isText(uuid) && oauthAccount?.accountUuid === uuid,
    alias: alias === undefined || isText(alias),
    plan: isText(plan),
    order: isPositive(order),
    isPaused: isFlag(isPaused),
    needsLogin: isFlag(needsLogin),
    thresholds: isObject(thresholds) && Object.values(thresholds).every(value => value === undefined || isPercent(value)),
    oauthAccount: isText(oauthAccount?.emailAddress),
  };
  return Object.keys(checks).filter(name => checks[name] === false);
}

function badFields(book: AccountBook): string[] {
  const { settings, accounts } = book;
  const isListed =
    Array.isArray(accounts) &&
    accounts.every(isObject) &&
    new Set(accounts.map(({ uuid }) => uuid)).size === accounts.length;
  const checks: Readonly<Record<string, boolean>> = {
    thresholds: [settings?.thresholds?.fiveHour, settings?.thresholds?.sevenDay].every(isPercent),
    handoffPercent: isPercent(settings?.handoffPercent),
    pollMinutes: isPositive(settings?.pollMinutes),
    accounts: isListed,
  };
  const bad = Object.keys(checks).filter(name => checks[name] === false);
  return isListed ? [...bad, ...accounts.flatMap(badFieldsOfAccount)] : bad;
}

export class Registry {
  constructor(
    private readonly state: StateDir,
    private readonly timing: LockTiming = LOCK_TIMING,
  ) {}

  async read(): Promise<AccountBook> {
    const stored = await this.state.readJson(FILE);
    if (stored === undefined) return EMPTY_BOOK;
    const book = (stored ?? {}) as AccountBook;
    const bad = badFields(book);
    if (bad.length > 0) throw new RegistryError(`계정 목록 파일의 모양이 다릅니다: ${bad.join(', ')}`);
    return book;
  }

  async recordLogin(oauthAccount: OauthAccount, plan: string): Promise<'added' | 'renewed'> {
    const uuid = oauthAccount.accountUuid;
    let outcome: 'added' | 'renewed' = 'added';
    await this.update(book => {
      const known = book.accounts.find(account => account.uuid === uuid);
      outcome = known === undefined ? 'added' : 'renewed';
      const base = known ?? { uuid, order: firstOrder(plan), isPaused: false, thresholds: {} };
      const next: Account = { ...base, plan, needsLogin: false, oauthAccount };
      return { ...book, accounts: [...book.accounts.filter(account => account !== known), next] };
    });
    return outcome;
  }

  async change(uuid: string, change: AccountChange): Promise<void> {
    await this.update(book => {
      if (!book.accounts.some(account => account.uuid === uuid)) throw new RegistryError('등록되지 않은 계정입니다');
      return {
        ...book,
        accounts: book.accounts.map(account => (account.uuid === uuid ? { ...account, ...change } : account)),
      };
    });
  }

  async remove(uuid: string): Promise<void> {
    await this.update(book => ({ ...book, accounts: book.accounts.filter(account => account.uuid !== uuid) }));
  }

  async changeSettings(change: Partial<Settings>): Promise<void> {
    await this.update(book => ({ ...book, settings: { ...book.settings, ...change } }));
  }

  private async update(change: (book: AccountBook) => AccountBook): Promise<void> {
    await this.state.withLock(LOCK, async () => {
      const next = change(await this.read());
      const bad = badFields(next);
      if (bad.length > 0) throw new RegistryError(`계정 목록에 넣을 수 없는 값입니다: ${bad.join(', ')}`);
      await this.state.writeJson(FILE, next);
    }, this.timing);
  }
}
