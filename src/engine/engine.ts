import { watch } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { type AccountBook, displayName, Registry, thresholdsOf } from '../accounts/registry';
import { reasonOf } from '../accounts/reason';
import { Vault } from '../accounts/vault';
import { type AnthropicApi, refreshLogin } from '../anthropic/oauth';
import { accountWatcher, atomicReplacer, type FileReplacer, readOauthAccount } from '../claude/config';
import { checkFormat } from '../claude/formatCheck';
import type { Keychain } from '../claude/keychain';
import { LOCK_TIMING, type LockTiming } from '../claude/locks';
import type { ClaudePlaces } from '../claude/paths';
import { type ClaudeBinary, siblingBinary, versionsToCheck } from '../claude/versions';
import { idleAccounts } from './chooser';
import {
  type EngineState,
  keepAnswer,
  type MenuAnswer,
  type NamedAccount,
  readState,
  type Snapshot,
  StateFile,
  type SwapReason,
} from './engineState';
import { Leader, NotLeading } from './leader';
import { Mailbox, type MenuAsk, type MenuRequest, type TabReport } from './mailbox';
import { areAllFailingLong, Poller, usageIn } from './poller';
import { SETTLE_MS, TabRequests } from './requests';
import type { StateDir } from './stateDir';
import { Swapper, type SwapResult } from './swap';

const BEAT_MS = 5_000;
const RETRY_CHECK_MS = { unavailable: 60_000, failed: 10 * 60_000, passed: Number.POSITIVE_INFINITY };
const KEEP_REPORTS_MS = 24 * 3_600_000;
const MOST_FAILURES = 3;
const LOG = 'swap-log.jsonl';
const MENU_WAIT = { waitMs: 60_000, retryMs: 200 };

export interface Announcer {
  readonly keysOf: (snapshot: Snapshot) => readonly string[];
  readonly announce: (snapshot: Snapshot, keys: readonly string[]) => void;
}

export interface EngineParts {
  readonly state: StateDir;
  readonly keychain: Keychain;
  readonly api: AnthropicApi;
  readonly places: ClaudePlaces;
  readonly extensionBinary: () => ClaudeBinary | undefined;
  readonly terminalBinary: () => Promise<ClaudeBinary | undefined>;
  readonly now?: () => number;
  readonly timing?: LockTiming;
  readonly replacer?: FileReplacer;
  readonly announcer?: Announcer;
  readonly menuWait?: typeof MENU_WAIT;
}

export class Engine {
  readonly registry: Registry;
  readonly vault: Vault;
  private readonly now: () => number;
  private readonly leader: Leader;
  private readonly file: StateFile;
  private readonly mailbox: Mailbox;
  private readonly poller: Poller;
  private readonly swapper: Swapper;
  private readonly tabs: TabRequests;
  private readonly currentAccount: () => Promise<string | undefined>;
  private isOpen = false;
  private checked: { readonly versions: string; readonly retryAt: number } | undefined;
  private running: Promise<void> | undefined;
  private isAskedAgain = false;

  constructor(private readonly parts: EngineParts) {
    const { state, keychain, api, places, now = Date.now, timing = LOCK_TIMING, replacer = atomicReplacer } = parts;
    const mustLead = (): Promise<void> => this.leader.mustLead();
    this.now = now;
    this.leader = new Leader(state, timing);
    this.file = new StateFile(state, mustLead);
    this.mailbox = new Mailbox(state);
    this.registry = new Registry(state, timing);
    this.vault = new Vault({
      keychain,
      state,
      refresh: login => refreshLogin(api, login, now),
      liveAccount: async () => (await readOauthAccount(places.configFile)).accountUuid,
      isLiveLogin: async words => {
        const live = await keychain.read(places.credentialService, places.credentialAccount);
        return words.some(word => live?.includes(word) === true);
      },
      timing,
    });
    const shared = { file: this.file, state, keychain, api, places, vault: this.vault, registry: this.registry, mustLead, now };
    this.poller = new Poller(shared);
    this.swapper = new Swapper({ ...shared, timing, replacer });
    this.tabs = new TabRequests({
      ...shared,
      mailbox: this.mailbox,
      poller: this.poller,
      swapper: this.swapper,
      swap: (to, reason, percent) => this.swap(to, reason, percent),
    });
    this.currentAccount = accountWatcher(places.configFile);
  }

  async lead(): Promise<boolean> {
    if (!(await this.leader.isLeading())) this.isOpen = false;
    return this.leader.lead();
  }

  resign(): Promise<void> {
    return this.leader.resign();
  }

  async start(onProblem: (reason: string) => void): Promise<() => Promise<void>> {
    const { state } = this.parts;
    const report = (error: unknown): void => onProblem(reasonOf(error, 'cc-relay 가 하던 일을 마치지 못했습니다'));
    const beat = (): void => void this.lead().then(() => this.run()).catch(report);
    const requests = state.pathOf('requests');
    await state.makeDir(requests);
    const watcher = watch(requests, () => void this.run().catch(report));
    watcher.on('error', report);
    const timer = setInterval(beat, BEAT_MS);
    beat();
    return async () => {
      clearInterval(timer);
      watcher.close();
      await this.running?.catch(() => undefined);
      await this.resign();
    };
  }

  async look(): Promise<Snapshot> {
    return { state: await readState(this.parts.state), book: await this.registry.read() };
  }

  async ask(request: MenuAsk): Promise<MenuAnswer> {
    const { waitMs, retryMs } = this.parts.menuWait ?? MENU_WAIT;
    const sent = await this.mailbox.send({ ...request, askedAt: this.now() });
    for (let waited = 0; waited < waitMs; waited += retryMs) {
      const answer = (await readState(this.parts.state)).menuAnswers[sent.id];
      if (answer !== undefined) return answer;
      await sleep(retryMs);
    }
    await this.mailbox.finish(sent);
    return { kind: 'refused', reason: '엔진의 답이 없습니다 — 상태 표시줄에서 지금 계정을 확인한 뒤 다시 하세요' };
  }

  async forget(uuid: string): Promise<void> {
    await this.vault.remove(uuid);
    await this.registry.remove(uuid);
  }

  run(): Promise<void> {
    this.isAskedAgain = true;
    this.running ??= this.runWhileAsked().finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  async tick(): Promise<void> {
    if (!(await this.leader.isLeading())) return;
    if (!this.isOpen) await this.open();
    let announce = (): void => undefined;
    try {
      const book = await this.work();
      this.state.trouble = undefined;
      announce = this.noteAlerts(book);
    } catch (error) {
      if (error instanceof NotLeading) return;
      this.state.trouble = reasonOf(error, `예상하지 못한 오류입니다(${error instanceof Error ? error.name : typeof error})`);
    }
    try {
      await this.file.save();
    } catch (error) {
      if (error instanceof NotLeading) return;
      throw error;
    }
    announce();
  }

  private get state(): EngineState {
    return this.file.data;
  }

  private async runWhileAsked(): Promise<void> {
    while (this.isAskedAgain) {
      this.isAskedAgain = false;
      await this.tick();
    }
  }

  private async open(): Promise<void> {
    await this.file.load();
    this.checked = undefined;
    this.tabs.lookAgain();
    this.poller.forgetLive();
    this.isOpen = true;
  }

  private noteAlerts(book: AccountBook): () => void {
    const { announcer } = this.parts;
    if (announcer === undefined) return () => undefined;
    const snapshot = { state: this.state, book };
    const keys = announcer.keysOf(snapshot);
    const fresh = keys.filter(key => !this.state.alerted.includes(key));
    this.state.alerted = keys;
    return () => {
      if (fresh.length > 0) announcer.announce(snapshot, fresh);
    };
  }

  private async work(): Promise<AccountBook> {
    const book = await this.registry.read();
    const reports = await this.mailbox.reports(this.now() - KEEP_REPORTS_MS);
    await this.noteAccount(book);
    this.describe(book);
    this.noteUsage(reports);
    const check = (): Promise<void> => this.checkClaude(reports, book.settings.pollMinutes * 60_000);
    await check();
    for (const request of await this.mailbox.menuRequests()) await this.serveMenu(request, check);
    await this.tabs.serve();
    await this.file.save();
    await this.poll();
    const after = await this.registry.read();
    this.describe(after);
    return after;
  }

  private nameIn({ accounts }: AccountBook, uuid: string): NamedAccount {
    const account = accounts.find(known => known.uuid === uuid);
    return { uuid, name: account === undefined ? '등록되지 않은 계정' : displayName(account) };
  }

  private describe(book: AccountBook): void {
    const { state } = this;
    const { settings, accounts } = book;
    state.handoffPercent = settings.handoffPercent;
    state.configDir = this.parts.places.configDir;
    if (state.current === undefined) return;
    const { uuid } = state.current;
    const account = accounts.find(known => known.uuid === uuid);
    const thresholds = account === undefined ? settings.thresholds : thresholdsOf(account, settings);
    state.current = { ...this.nameIn(book, uuid), thresholds };
    if (account === undefined || state.stop?.kind !== 'unregistered') return;
    state.stop = undefined;
    this.tabs.lookAgain();
  }

  private async noteAccount(book: AccountBook): Promise<void> {
    const { state } = this;
    const uuid = await this.currentAccount();
    if (uuid === undefined || uuid === state.current?.uuid) return;
    const to = this.nameIn(book, uuid);
    if (state.current !== undefined) {
      state.lastSwap = { at: this.now(), from: this.nameIn(book, state.current.uuid), to, reason: 'login' };
      this.checked = undefined;
      this.tabs.lookAgain();
      this.poller.forgetLive();
    }
    state.current = { ...to, thresholds: book.settings.thresholds };
  }

  private noteUsage(reports: readonly TabReport[]): void {
    const { current, lastSwap, readings } = this.state;
    if (current === undefined) return;
    const settledAt = lastSwap === undefined ? 0 : lastSwap.at + SETTLE_MS;
    const mine = reports.filter(({ stepStartedAt = -1, usage }) => stepStartedAt >= settledAt && (usage.fiveHour ?? usage.sevenDay) !== undefined);
    const newest = mine.reduce<TabReport | undefined>((best, one) => (best !== undefined && best.at >= one.at ? best : one), undefined);
    if (newest === undefined || newest.at <= (readings[current.uuid]?.at ?? 0)) return;
    readings[current.uuid] = { usage: newest.usage, at: newest.at, triedAt: newest.at };
  }

  private async checkClaude(reports: readonly TabReport[], recentMs: number): Promise<void> {
    const { state } = this;
    const { keychain, places, extensionBinary, terminalBinary } = this.parts;
    const terminal = await terminalBinary();
    const recent = reports.filter(({ at }) => this.now() - at <= recentMs);
    const inUse = [...recent.flatMap(({ version }) => version ?? []), ...(terminal === undefined ? [] : [terminal.version]), ...state.failedVersions];
    const newVersions = versionsToCheck(inUse, state.passedVersions);
    const versions = newVersions.join();
    if (this.checked?.versions === versions && this.now() < this.checked.retryAt) return;
    state.check = { kind: 'pending' };
    await this.file.save();
    const ours = extensionBinary();
    const siblings = ours === undefined ? [] : newVersions.map(version => siblingBinary(ours, version));
    const binaries = [ours, terminal, ...siblings].filter((binary): binary is ClaudeBinary => binary !== undefined);
    state.check = await checkFormat({ keychain, places, newVersions, binaries });
    const { kind } = state.check;
    if (kind === 'passed') {
      state.passedVersions = [...state.passedVersions, ...newVersions];
      state.failedVersions = [];
    }
    if (state.check.kind === 'failed') state.failedVersions = [...new Set([...state.failedVersions, ...(state.check.versions ?? [])])].sort();
    this.checked = { versions: kind === 'passed' ? '' : versions, retryAt: this.now() + RETRY_CHECK_MS[kind] };
  }

  private async serveMenu(request: MenuRequest, check: () => Promise<void>): Promise<void> {
    await this.mailbox.finish(request);
    if (this.now() - request.askedAt >= MENU_WAIT.waitMs) return;
    const answer = await this.answerMenu(request, check);
    keepAnswer(this.state.menuAnswers, request.id, answer);
    await this.file.save();
  }

  private async answerMenu(request: MenuRequest, check: () => Promise<void>): Promise<MenuAnswer> {
    if (request.reason === 'swap') return this.swapByHand(request.to);
    if (request.reason === 'recheck') {
      const ours = this.parts.extensionBinary()?.version;
      this.state.failedVersions = this.state.failedVersions.filter(version => version === ours);
      this.state.stop = undefined;
      this.state.failures = 0;
      this.checked = undefined;
      this.tabs.lookAgain();
      await check();
      const result = this.state.check;
      return 'reason' in result ? { kind: 'refused', reason: result.reason } : { kind: 'done' };
    }
    const idle = idleAccounts(await this.registry.read(), this.state.current?.uuid);
    await this.poller.refresh(idle.map(({ uuid }) => uuid), 0);
    return { kind: 'done' };
  }

  private async swapByHand(uuid: string): Promise<MenuAnswer> {
    const { check, stop } = this.state;
    const refused = (reason: string): MenuAnswer => ({ kind: 'refused', reason });
    if (check.kind !== 'passed') return refused('자동 교체 멈춤 — 손으로 `/login` 하세요');
    if (stop?.kind === 'notRestored' || stop?.kind === 'mixed') return refused(stop.reason);
    const account = (await this.registry.read()).accounts.find(known => known.uuid === uuid);
    if (account === undefined) return refused('등록되지 않은 계정입니다');
    if (account.isPaused) return refused('보류한 계정입니다 — 재개한 뒤 다시 하세요');
    if (account.needsLogin) return refused('다시 로그인이 필요한 계정입니다 — 다시 로그인한 뒤 하세요');
    await this.poller.refresh([uuid]);
    const reading = this.state.readings[uuid];
    if (usageIn(reading) === undefined) return refused(`그 계정을 조회하지 못했습니다 — ${reading?.failure?.reason ?? '값이 없습니다'}`);
    const result = await this.swap(uuid, 'menu', undefined);
    return result.kind === 'swapped' ? { kind: 'done' } : refused(result.reason);
  }

  private async swap(to: string, reason: SwapReason, percent: number | undefined): Promise<SwapResult> {
    const { state } = this;
    const result = await this.swapper.swapTo(to);
    if (result.kind === 'refused') return result;
    if (result.kind !== 'swapped') {
      if (result.kind === 'failed') state.failures += 1;
      const kind = result.kind === 'failed' ? 'failures' : result.kind;
      if (kind !== 'failures' || state.failures >= MOST_FAILURES) state.stop = { kind, reason: result.reason, at: this.now() };
      await this.file.save();
      return result;
    }
    const book = await this.registry.read();
    const record = { at: result.at, from: this.nameIn(book, result.from), to: this.nameIn(book, to), reason, percent };
    state.failures = 0;
    state.lastSwap = record;
    state.current = { ...record.to, thresholds: book.settings.thresholds };
    this.describe(book);
    this.tabs.lookAgain();
    this.poller.forgetLive();
    await this.file.save();
    await this.parts.state.appendLine(LOG, record);
    return result;
  }

  private async poll(): Promise<void> {
    const book = await this.registry.read();
    const idle = idleAccounts(book, this.state.current?.uuid).map(({ uuid }) => uuid);
    await this.poller.refresh(idle, book.settings.pollMinutes * 60_000);
    const { readings } = this.state;
    const known = new Set(book.accounts.map(({ uuid }) => uuid)).add(this.state.current?.uuid ?? '');
    for (const uuid of Object.keys(readings)) if (!known.has(uuid)) delete readings[uuid];
    this.state.areIdleReadingsFailing = areAllFailingLong(idle.map(uuid => readings[uuid]), this.now());
  }
}
