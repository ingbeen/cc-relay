import { type Account, displayName, type Registry, type Settings, type Thresholds, thresholdsOf } from '../accounts/registry';
import { reasonOf } from '../accounts/reason';
import type { SignInResult } from '../accounts/signin';
import type { UsageWindow } from '../anthropic/usage';
import { inSwapOrder } from '../engine/chooser';
import type { Engine } from '../engine/engine';
import type { Snapshot, WindowName } from '../engine/engineState';
import { usageIn } from '../engine/poller';
import { type Concern, concernsOf, plain, type Remedy, timeText } from './notify';
import { percentText } from './statusBar';

const MINUTE_MS = 60_000;
const TITLE = 'cc-relay 계정';
const LOST_AT_SWAP =
  '지금 쓰는 계정입니다 — 이 새 로그인은 다음 교체 때 지금 로그인으로 덮입니다. 지금 로그인을 새로 하려면 Claude Code 에서 /login 하세요';
const WINDOW_LABELS: Readonly<Record<WindowName, string>> = { fiveHour: '5시간', sevenDay: '주간' };
const PLAN_LABELS: Readonly<Record<string, string>> = { max: 'Max', pro: 'Pro', unknown: '요금제 모름' };

type Status = '사용 중' | '대기' | '임계' | '보류' | '재로그인 필요';
type NextStep = 'reopen' | 'close';
export type AccountAction = 'swap' | 'pause' | 'thresholds' | 'order' | 'alias' | 'login' | 'remove';

const ICONS: Readonly<Record<Status, string>> = {
  '사용 중': 'circle-filled',
  대기: 'circle-outline',
  임계: 'warning',
  보류: 'debug-pause',
  '재로그인 필요': 'key',
};

export interface MenuItem {
  readonly label: string;
  readonly description?: string;
  readonly detail?: string;
  readonly run?: () => Promise<NextStep>;
}

export interface Screen {
  readonly pick: (title: string, hint: string, items: readonly MenuItem[]) => Promise<MenuItem | undefined>;
  readonly type: (title: string, hint: string, value: string, problemOf: (text: string) => string | undefined) => Promise<string | undefined>;
  readonly confirm: (question: string, detail: string, yes: string) => Promise<boolean>;
  readonly warn: (message: string) => void;
  readonly busy: <T>(title: string, work: () => Promise<T>) => Promise<T>;
}

export interface MenuParts {
  readonly engine: Pick<Engine, 'look' | 'ask' | 'forget'> & { readonly registry: Pick<Registry, 'change' | 'changeSettings'> };
  readonly signIn: () => Promise<SignInResult>;
  readonly screen: Screen;
  readonly now?: () => number;
}

function statusOf(account: Account, { state, book }: Snapshot, now: number): Status {
  const { uuid, isPaused, needsLogin } = account;
  if (uuid === state.current?.uuid) return '사용 중';
  if (isPaused) return '보류';
  if (needsLogin) return '재로그인 필요';
  const limits = thresholdsOf(account, book.settings);
  const usage = state.readings[uuid]?.usage;
  const isOver = (name: WindowName): boolean => {
    const { percent = 0, resetsAt = Number.POSITIVE_INFINITY } = usage?.[name] ?? {};
    return resetsAt > now && percent >= limits[name];
  };
  return isOver('fiveHour') || isOver('sevenDay') ? '임계' : '대기';
}

function inMenuOrder(snapshot: Snapshot, now: number): Account[] {
  const ranks: readonly Status[] = ['사용 중', '대기', '임계', '재로그인 필요', '보류'];
  const { state, book } = snapshot;
  const accounts = inSwapOrder(book.accounts, uuid => usageIn(state.readings[uuid]));
  return ranks.flatMap(status => accounts.filter(account => statusOf(account, snapshot, now) === status));
}

function resetText(name: WindowName, window: UsageWindow | undefined, now: number): string {
  const label = WINDOW_LABELS[name];
  if (window === undefined) return `${label} 한도 없음`;
  if (window.resetsAt === undefined) return `${label} 리셋 미정`;
  return window.resetsAt <= now ? `${label} 리셋됨` : `${label} 리셋 ${timeText(window.resetsAt, now)}`;
}

function ageText(ms: number): string {
  const minutes = Math.max(1, Math.floor(ms / MINUTE_MS));
  if (minutes < 120) return `${minutes}분 전 값`;
  return minutes < 48 * 60 ? `${Math.floor(minutes / 60)}시간 전 값` : `${Math.floor(minutes / 1_440)}일 전 값`;
}

function readingTexts(account: Account, { state, book }: Snapshot, now: number): string[] {
  const reading = state.readings[account.uuid];
  const failure = reading?.failure === undefined ? '' : `조회 실패: ${reading.failure.reason}`;
  if (reading?.usage === undefined || reading.at === undefined) return [failure === '' ? '아직 사용량을 모릅니다' : failure];
  const { usage, at } = reading;
  const isOld = failure !== '' || now - at > (book.settings.pollMinutes + 1) * MINUTE_MS;
  const age = isOld ? [failure === '' ? ageText(now - at) : `${ageText(now - at)}(${failure})`] : [];
  return [resetText('fiveHour', usage.fiveHour, now), resetText('sevenDay', usage.sevenDay, now), ...age];
}

function accountItem(account: Account, snapshot: Snapshot, now: number): MenuItem {
  const status = statusOf(account, snapshot, now);
  const usage = snapshot.state.readings[account.uuid]?.usage;
  const percents = `5시간 ${percentText(usage?.fiveHour, now)} · 주간 ${percentText(usage?.sevenDay, now)}`;
  return {
    label: `$(${ICONS[status]}) ${displayName(account)} · ${percents}`,
    description: status,
    detail: [PLAN_LABELS[account.plan] ?? account.plan, ...readingTexts(account, snapshot, now)].join(' · '),
  };
}

const wholeNumber = (most: number): ((text: string) => string | undefined) => text => {
  const isGood = /^\d{1,6}$/.test(text.trim()) && Number(text) >= 1 && Number(text) <= most;
  return isGood ? undefined : `1 ~ ${most} 사이의 정수를 넣으세요`;
};

const thresholdsText = ({ fiveHour, sevenDay }: Thresholds): string => `5시간 ${fiveHour}% · 주간 ${sevenDay}%`;

export class Menu {
  constructor(private readonly parts: MenuParts) {}

  async open(): Promise<void> {
    let next: NextStep = 'reopen';
    while (next === 'reopen') next = await this.guard(() => this.openOnce());
  }

  async remedy(remedy: Remedy): Promise<void> {
    if ((await this.guard(() => this.fix(remedy))) === 'reopen') await this.open();
  }

  async actOnAccount(action: AccountAction, title: string): Promise<void> {
    await this.guard(async () => {
      const { now } = this;
      const snapshot = await this.parts.engine.look();
      const items = inMenuOrder(snapshot, now).flatMap((account): MenuItem[] => {
        const run = this.actionsOf(account, snapshot)[action]?.run;
        return run === undefined ? [] : [{ ...accountItem(account, snapshot, now), run }];
      });
      if (items.length > 0) return this.choose(title, '계정을 고르세요', items, 'close');
      this.parts.screen.warn('고를 계정이 없습니다 — 계정 추가로 등록한 뒤 다시 하세요');
      return 'close';
    });
  }

  async setDefaultThresholds(): Promise<void> {
    await this.guard(() => this.changeDefaultThresholds());
  }

  async setHandoffPercent(): Promise<void> {
    await this.guard(() => this.changeHandoffPercent());
  }

  async setPollMinutes(): Promise<void> {
    await this.guard(() => this.changePollMinutes());
  }

  private get now(): number {
    return (this.parts.now ?? Date.now)();
  }

  private async guard(work: () => Promise<NextStep>): Promise<NextStep> {
    try {
      return await work();
    } catch (error) {
      this.parts.screen.warn(plain(reasonOf(error, '하던 일을 마치지 못했습니다')));
      return 'close';
    }
  }

  private async choose(title: string, hint: string, items: readonly MenuItem[], otherwise: NextStep): Promise<NextStep> {
    const picked = await this.parts.screen.pick(title, hint, items);
    return picked?.run === undefined ? otherwise : picked.run();
  }

  private async openOnce(): Promise<NextStep> {
    const { now } = this;
    const snapshot = await this.parts.engine.look();
    const { settings } = snapshot.book;
    const accounts = inMenuOrder(snapshot, now).map(account => ({
      ...accountItem(account, snapshot, now),
      run: () => this.pickAction(account.uuid),
    }));
    const concerns = concernsOf(snapshot, now).map(concern => this.concernItem(concern));
    const items: MenuItem[] = [
      ...accounts,
      ...(concerns.length === 0 ? [] : [{ label: '확인할 것' }, ...concerns]),
      { label: '관리' },
      { label: '$(add) 계정 추가', run: () => this.fix({ kind: 'add' }) },
      { label: '$(refresh) 지금 새로고침', run: () => this.fix({ kind: 'refresh' }) },
      { label: '$(pulse) 다시 점검', run: () => this.fix({ kind: 'recheck' }) },
      { label: '$(dashboard) 기본 임계', description: thresholdsText(settings.thresholds), run: () => this.changeDefaultThresholds() },
      { label: '$(arrow-swap) 맥락 인계 기준', description: `${settings.handoffPercent}%`, run: () => this.changeHandoffPercent() },
      { label: '$(clock) 조회 주기', description: `${settings.pollMinutes}분`, run: () => this.changePollMinutes() },
    ];
    return this.choose(TITLE, '계정을 고르면 교체 · 보류 · 임계 · 순서 등을 할 수 있습니다', items, 'close');
  }

  private concernItem({ title, detail, remedy }: Concern): MenuItem {
    return { label: `$(info) ${title}`, detail: plain(detail), run: () => this.fix(remedy) };
  }

  private async pickAction(uuid: string): Promise<NextStep> {
    const snapshot = await this.parts.engine.look();
    const account = snapshot.book.accounts.find(known => known.uuid === uuid);
    if (account === undefined) return 'reopen';
    const { label, description, detail } = accountItem(account, snapshot, this.now);
    const items = Object.values(this.actionsOf(account, snapshot));
    return this.choose(label.replace(/^\$\([^)]*\) /, ''), `${description} · ${detail}`, items, 'reopen');
  }

  private actionsOf(account: Account, snapshot: Snapshot): Partial<Record<AccountAction, MenuItem>> {
    const { state, book: { settings } } = snapshot;
    const { uuid, isPaused, order, alias } = account;
    const isCurrent = uuid === state.current?.uuid;
    const isOwn = Object.values(account.thresholds).some(value => value !== undefined);
    const thresholds = `${thresholdsText(thresholdsOf(account, settings))}${isOwn ? '' : ' (기본값)'}`;
    const isOver = statusOf(account, snapshot, this.now) === '임계';
    const description = isOver ? '임계를 넘은 계정입니다 — 쓸 수 있는 다른 계정이 있으면 곧 다시 바뀝니다' : undefined;
    const swap = { label: '$(arrow-right) 지금 이 계정으로 교체', description, run: () => this.swapTo(uuid) };
    return {
      ...(isCurrent ? {} : { swap }),
      pause: isPaused
        ? { label: '$(debug-continue) 재개', description: '다시 자동 교체에 넣습니다', run: () => this.change(uuid, { isPaused: false }) }
        : { label: '$(debug-pause) 보류', description: '자동 교체와 조회에서 뺍니다', run: () => this.change(uuid, { isPaused: true }) },
      thresholds: { label: '$(dashboard) 임계 조정', description: thresholds, run: () => this.changeThresholds(account, settings) },
      order: { label: '$(list-ordered) 순서', description: `${order}`, run: () => this.changeOrder(account) },
      alias: { label: '$(tag) 별칭', description: alias ?? '없음', run: () => this.changeAlias(account) },
      login: { label: '$(key) 다시 로그인', run: () => this.fix({ kind: 'login', uuid }) },
      remove: { label: '$(trash) 삭제', run: () => this.remove(account, isCurrent) },
    };
  }

  private async fix(remedy: Remedy): Promise<NextStep> {
    if (remedy.kind === 'add') return this.signIn(undefined);
    if (remedy.kind === 'login') return this.signIn(remedy.uuid);
    const { kind } = remedy;
    const title = kind === 'recheck' ? 'cc-relay 점검 중' : 'cc-relay 사용량 조회 중';
    const answer = await this.parts.screen.busy(title, () => this.parts.engine.ask({ reason: kind }));
    if (answer.kind === 'refused') this.parts.screen.warn(plain(answer.reason));
    return 'reopen';
  }

  private async swapTo(to: string): Promise<NextStep> {
    const { engine, screen } = this.parts;
    const answer = await screen.busy('cc-relay 계정 교체 중', () => engine.ask({ reason: 'swap', to }));
    if (answer.kind === 'refused') screen.warn(`바꾸지 않았습니다 — ${plain(answer.reason)}`);
    return 'close';
  }

  private async signIn(expected: string | undefined): Promise<NextStep> {
    const { engine, screen, signIn } = this.parts;
    const before = (await engine.look()).book;
    const result = await signIn();
    if (result.kind === 'cancelled') return 'close';
    if (result.kind === 'failed') {
      screen.warn(plain(result.reason));
      return 'close';
    }
    const { state: { current }, book: { accounts } } = await engine.look();
    const nameOf = (uuid: string): string => accounts.filter(account => account.uuid === uuid).map(displayName).join();
    if (expected !== undefined && expected !== result.uuid) {
      screen.warn(`${nameOf(expected)} 이(가) 아니라 ${nameOf(result.uuid)} 계정으로 로그인했습니다 — 그 계정으로 등록했습니다`);
    }
    const wasListed = before.accounts.some(({ uuid }) => uuid === result.uuid);
    if (wasListed && result.uuid === current?.uuid) screen.warn(LOST_AT_SWAP);
    await screen.busy('cc-relay 사용량 조회 중', () => engine.ask({ reason: 'refresh' }));
    return 'reopen';
  }

  private async change(uuid: string, change: Parameters<Registry['change']>[1]): Promise<NextStep> {
    await this.parts.engine.registry.change(uuid, change);
    return 'reopen';
  }

  private async changeSettings(change: Partial<Settings>): Promise<NextStep> {
    await this.parts.engine.registry.changeSettings(change);
    return 'reopen';
  }

  private async typeNumber(title: string, hint: string, value: number, most: number): Promise<number | undefined> {
    const typed = await this.parts.screen.type(title, hint, String(value), wholeNumber(most));
    return typed === undefined ? undefined : Number(typed);
  }

  private pickThreshold(title: string, now: Thresholds, save: (change: Partial<Thresholds>) => Promise<NextStep>, more: readonly MenuItem[]): Promise<NextStep> {
    const itemOf = (name: WindowName): MenuItem => ({
      label: WINDOW_LABELS[name],
      description: `${now[name]}%`,
      run: async () => {
        const percent = await this.typeNumber(`${title} — ${WINDOW_LABELS[name]}`, '사용량이 이 % 에 닿으면 다음 계정으로 바꿉니다(1 ~ 100)', now[name], 100);
        return percent === undefined ? 'reopen' : save({ [name]: percent });
      },
    });
    return this.choose(title, '바꿀 한도를 고르세요', [itemOf('fiveHour'), itemOf('sevenDay'), ...more], 'reopen');
  }

  private changeThresholds(account: Account, settings: Settings): Promise<NextStep> {
    const { uuid, thresholds } = account;
    const back: MenuItem = {
      label: '기본값으로 되돌리기',
      description: thresholdsText(settings.thresholds),
      run: () => this.change(uuid, { thresholds: {} }),
    };
    const save = (change: Partial<Thresholds>): Promise<NextStep> => this.change(uuid, { thresholds: { ...thresholds, ...change } });
    return this.pickThreshold(`${displayName(account)} 임계`, thresholdsOf(account, settings), save, [back]);
  }

  private async changeDefaultThresholds(): Promise<NextStep> {
    const { thresholds } = (await this.parts.engine.look()).book.settings;
    return this.pickThreshold('기본 임계', thresholds, change => this.changeSettings({ thresholds: { ...thresholds, ...change } }), []);
  }

  private async changeHandoffPercent(): Promise<NextStep> {
    const { handoffPercent } = (await this.parts.engine.look()).book.settings;
    const percent = await this.typeNumber('맥락 인계 기준', '맥락이 이 % 에 닿으면 Claude 에게 인계를 요청합니다(1 ~ 100)', handoffPercent, 100);
    return percent === undefined ? 'reopen' : this.changeSettings({ handoffPercent: percent });
  }

  private async changePollMinutes(): Promise<NextStep> {
    const { pollMinutes } = (await this.parts.engine.look()).book.settings;
    const minutes = await this.typeNumber('조회 주기', '쉬는 계정의 사용량을 이 분마다 조회합니다(1 ~ 1440)', pollMinutes, 1_440);
    return minutes === undefined ? 'reopen' : this.changeSettings({ pollMinutes: minutes });
  }

  private async changeOrder(account: Account): Promise<NextStep> {
    const hint = '작을수록 먼저 바꿉니다. 같으면 남은 한도가 큰 계정이 먼저입니다(1 ~ 99)';
    const order = await this.typeNumber(`${displayName(account)} 순서`, hint, account.order, 99);
    return order === undefined ? 'reopen' : this.change(account.uuid, { order });
  }

  private async changeAlias(account: Account): Promise<NextStep> {
    const { uuid, alias = '' } = account;
    const typed = await this.parts.screen.type(`${displayName(account)} 별칭`, '비우면 이메일 앞부분을 씁니다', alias, () => undefined);
    if (typed === undefined) return 'reopen';
    return this.change(uuid, { alias: typed.trim() === '' ? undefined : typed.trim() });
  }

  private async remove(account: Account, isCurrent: boolean): Promise<NextStep> {
    const { engine, screen } = this.parts;
    const name = displayName(account);
    const note = isCurrent ? ' 지금 쓰는 계정이라, 지우면 다시 등록할 때까지 자동 교체를 하지 않습니다.' : '';
    const detail = `이 맥에 보관한 로그인만 지웁니다. 서버에서 로그아웃하지는 않습니다.${note}`;
    if (await screen.confirm(`${name} 계정을 삭제할까요?`, detail, '삭제')) await engine.forget(account.uuid);
    return 'reopen';
  }
}
