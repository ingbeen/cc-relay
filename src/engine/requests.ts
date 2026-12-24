import type { AccountBook, Registry, Thresholds } from '../accounts/registry';
import type { Usage } from '../anthropic/usage';
import { type Choice, choose, earliest, idleAccounts, isUnder, windowsOf } from './chooser';
import {
  type EngineState,
  type HeldWindow,
  isSwapAllowed,
  keepAnswer,
  type Reading,
  type StateFile,
  type SwapReason,
  type TabAnswer,
  type WindowName,
} from './engineState';
import type { Mailbox, TabRequest } from './mailbox';
import { type Poller, REUSE_MS, usageIn } from './poller';
import type { Swapper, SwapResult } from './swap';

export const SETTLE_MS = 15_400;
const PATIENCE_MS = 5 * 3_600_000;
const NOTHING: Choice = { isUnsure: false };
const WINDOW_MS: Readonly<Record<WindowName, number>> = { fiveHour: 5 * 3_600_000, sevenDay: 7 * 24 * 3_600_000 };

export interface TabRequestsParts {
  readonly file: StateFile;
  readonly mailbox: Mailbox;
  readonly registry: Pick<Registry, 'read'>;
  readonly poller: Poller;
  readonly swapper: Pick<Swapper, 'confirmLiveAccount'>;
  readonly swap: (to: string, reason: SwapReason, percent: number | undefined) => Promise<SwapResult>;
  readonly now: () => number;
}

interface Hold {
  readonly until: number;
  readonly key: string;
  readonly lookedAt: number;
}

type Release = 'all' | 'blocked' | 'none';

interface Outlook {
  readonly choice: Choice;
  readonly isUnsure: boolean;
  readonly refusal?: string;
}

function overWindows(request: TabRequest, seen: Usage, limitOf: (name: WindowName) => number): HeldWindow[] {
  return windowsOf(seen)
    .filter(([name, { percent }]) => percent !== undefined && percent >= limitOf(name))
    .map(([name, { resetsAt }]) => ({
      name,
      endsAt: resetsAt ?? request.usage[name]?.resetsAt ?? request.stepStartedAt + WINDOW_MS[name],
    }));
}

function endedSince({ usage, stepStartedAt }: TabRequest, seen: Usage, now: number): HeldWindow[] {
  const isBetween = (at: number | undefined): at is number => at !== undefined && stepStartedAt < at && at <= now;
  return windowsOf(seen).flatMap(([name, { resetsAt }]) => {
    const startedAt = resetsAt === undefined ? undefined : resetsAt - WINDOW_MS[name];
    const endsAt = [startedAt, usage[name]?.resetsAt].find(isBetween);
    return endsAt === undefined ? [] : [{ name, endsAt }];
  });
}

function blockedWindows(request: TabRequest, seen: Usage, thresholds: Thresholds, now: number): HeldWindow[] {
  const full = overWindows(request, seen, () => 100);
  const ended = endedSince(request, seen, now).filter(({ name }) => !full.some(window => window.name === name));
  const blocking = [...full, ...ended];
  return blocking.length > 0 ? blocking : overWindows(request, seen, name => thresholds[name]);
}

function carriedWindows(request: TabRequest): HeldWindow[] {
  const openWindows = (limit: number): HeldWindow[] =>
    overWindows(request, request.usage, () => limit).filter(({ endsAt }) => endsAt > request.stepStartedAt);
  const full = openWindows(100);
  if (full.length > 0) return full;
  const all = openWindows(0).sort((one, other) => one.endsAt - other.endsAt);
  return all.slice(0, 1);
}

function releaseOf(blocked: readonly HeldWindow[], live: Reading, thresholds: Thresholds, now: number): Release {
  if (blocked.length === 0 || live.failure?.kind === 'unavailable') return 'none';
  const haveEnded = blocked.every(({ endsAt }) => endsAt <= now);
  const usage = usageIn(live);
  if (usage === undefined) return haveEnded ? 'all' : 'none';
  if (isUnder(usage, thresholds)) return 'all';
  const areUnder = blocked.every(({ name }) => {
    const window = usage[name];
    return window === undefined || (window.percent === undefined ? haveEnded : window.percent < thresholds[name]);
  });
  return areUnder ? 'blocked' : 'none';
}

function endOf(windows: readonly HeldWindow[]): number | undefined {
  return windows.length === 0 ? undefined : Math.max(...windows.map(({ endsAt }) => endsAt));
}

export class TabRequests {
  private hold: Hold | undefined;
  private retrySwapAt = 0;

  constructor(private readonly parts: TabRequestsParts) {}

  lookAgain(): void {
    this.hold = undefined;
    this.retrySwapAt = 0;
  }

  async serve(): Promise<void> {
    const book = await this.parts.registry.read();
    const pending = await this.sort(book);
    if (pending.length === 0) this.rest();
    else if (this.isLookDue(pending, book)) await this.look(pending, book);
  }

  private get state(): EngineState {
    return this.parts.file.data;
  }

  private rest(): void {
    this.hold = undefined;
    this.state.shortage = undefined;
    this.state.refusal = undefined;
    this.parts.poller.forgetLive();
  }

  private thresholds({ settings }: AccountBook): Thresholds {
    return this.state.current?.thresholds ?? settings.thresholds;
  }

  private answerTo({ id, stepStartedAt }: TabRequest): TabAnswer | undefined {
    const answer = this.state.answers[id];
    return answer?.stepStartedAt === stepStartedAt ? answer : undefined;
  }

  private continueTab({ id, stepStartedAt }: TabRequest, after: number): void {
    keepAnswer(this.state.answers, id, { stepStartedAt, kind: 'continue', after });
  }

  private async sort(book: AccountBook): Promise<TabRequest[]> {
    const { mailbox, file, now } = this.parts;
    const { state } = this;
    const settledAt = state.lastSwap === undefined ? 0 : state.lastSwap.at + SETTLE_MS;
    const pending: TabRequest[] = [];
    const finished: TabRequest[] = [];
    const waits: EngineState['waits'] = {};
    for (const request of await mailbox.tabRequests()) {
      const answer = this.answerTo(request);
      const isStale = request.stepStartedAt < settledAt;
      if (request.reason === 'limit' && answer === undefined && !isStale) {
        const known = state.waits[request.id];
        const isKnown = known?.stepStartedAt === request.stepStartedAt;
        waits[request.id] = isKnown ? known : { stepStartedAt: request.stepStartedAt, seenAt: now() };
        pending.push(request);
        continue;
      }
      if (request.reason === 'limit' && answer === undefined) this.continueTab(request, settledAt);
      const isOver = isStale || answer?.kind === 'continue' || this.expiryOf(request, book) <= now();
      (isOver ? finished : pending).push(request);
    }
    state.waits = waits;
    if (finished.length > 0) await file.save();
    for (const request of finished) await mailbox.finish(request);
    return pending;
  }

  private heldBy(request: TabRequest, book: AccountBook): readonly HeldWindow[] {
    const answer = this.answerTo(request);
    if (answer?.kind === 'giveUp') return answer.blocked;
    const thresholds = this.thresholds(book);
    if (request.reason === 'threshold') return overWindows(request, request.usage, name => thresholds[name]);
    const blocked = this.state.waits[request.id]?.blocked;
    return blocked ?? carriedWindows(request);
  }

  private expiryOf(request: TabRequest, book: AccountBook): number {
    const unknownEnd = request.reason === 'limit' ? request.stepStartedAt + WINDOW_MS.sevenDay : 0;
    return endOf(this.heldBy(request, book)) ?? unknownEnd;
  }

  private keyOf(book: AccountBook): string {
    const accounts = book.accounts.map(({ uuid, isPaused, needsLogin, thresholds }) => [uuid, isPaused, needsLogin, thresholds]);
    return JSON.stringify([accounts, book.settings.thresholds, isSwapAllowed(this.state)]);
  }

  private isLookDue(requests: readonly TabRequest[], book: AccountBook): boolean {
    const { hold, state } = this;
    if (hold === undefined || this.parts.now() >= hold.until || hold.key !== this.keyOf(book)) return true;
    if (Object.values(state.waits).some(({ seenAt }) => seenAt > hold.lookedAt)) return true;
    return isSwapAllowed(state) && this.parts.now() >= this.retrySwapAt && this.chooseNow(requests, book).candidate !== undefined;
  }

  private chooseNow(requests: readonly TabRequest[], book: AccountBook): Choice {
    const { readings, current, modelLimitedAt } = this.state;
    const oldestAt = this.parts.now() - PATIENCE_MS;
    const idle = idleAccounts(book, current?.uuid);
    const usable = this.isModelLimited(requests, book) ? idle.filter(({ uuid }) => (modelLimitedAt[uuid] ?? 0) <= oldestAt) : idle;
    return choose(usable, book.settings, uuid => usageIn(readings[uuid]));
  }

  private isModelLimited(requests: readonly TabRequest[], book: AccountBook): boolean {
    return requests.every(request => this.causeOf(request, book).length === 0);
  }

  private causeOf(request: TabRequest, book: AccountBook): readonly HeldWindow[] {
    const wait = this.state.waits[request.id];
    const isUndecided = wait !== undefined && wait.blocked === undefined;
    return isUndecided ? blockedWindows(request, request.usage, this.thresholds(book), this.parts.now()) : this.heldBy(request, book);
  }

  private async look(requests: readonly TabRequest[], book: AccountBook): Promise<void> {
    const lookedAt = this.parts.now();
    const { releases, isUnsure: isLiveUnsure } = await this.readReleases(requests, book);
    const waiting = this.continueReleased(requests, request => releases.get(request) === 'all');
    const outlook: Outlook | 'swapped' = waiting.length > 0 ? await this.trySwap(waiting, book) : { choice: NOTHING, isUnsure: false };
    if (outlook === 'swapped') {
      this.rest();
      await this.sort(await this.parts.registry.read());
      return;
    }
    const { choice } = outlook;
    const isUnsure = outlook.isUnsure || isLiveUnsure;
    const left = this.continueReleased(waiting, request => releases.get(request) === 'blocked');
    if (!outlook.isUnsure) this.giveUpHopeless(left, choice, lookedAt, book);

    const { state } = this;
    state.refusal = outlook.refusal;
    const willResume = Object.keys(state.waits).length > 0;
    const earliestReset = earliest([choice.earliestReset, ...left.map(request => endOf(this.heldBy(request, book)))]);
    const isShort = isSwapAllowed(state) && choice.candidate === undefined && left.length > 0;
    state.shortage = isShort ? { earliestReset, willResume } : undefined;
    const soon = this.retrySwapAt > lookedAt ? this.retrySwapAt : lookedAt + REUSE_MS;
    const next = earliestReset === undefined ? Number.POSITIVE_INFINITY : earliestReset > lookedAt ? earliestReset : soon;
    this.hold = {
      until: isUnsure ? soon : next,
      key: this.keyOf(await this.parts.registry.read()),
      lookedAt,
    };
    if (willResume && isSwapAllowed(state)) await this.parts.swapper.confirmLiveAccount();
  }

  private async trySwap(requests: readonly TabRequest[], book: AccountBook): Promise<Outlook | 'swapped'> {
    const { check, current, modelLimitedAt } = this.state;
    if (!isSwapAllowed(this.state)) return { choice: NOTHING, isUnsure: check.kind === 'pending' || check.kind === 'unavailable' };
    const triedAt = this.parts.now();
    if (triedAt < this.retrySwapAt) return { choice: this.chooseNow(requests, book), isUnsure: true, refusal: this.state.refusal };
    await this.parts.poller.refresh(idleAccounts(book, current?.uuid).map(({ uuid }) => uuid));
    const choice = this.chooseNow(requests, await this.parts.registry.read());
    if (choice.candidate === undefined) return { choice, isUnsure: choice.isUnsure };
    const isModelLimited = this.isModelLimited(requests, book);
    const result = await this.swapFor(requests, choice.candidate.uuid, book);
    const { kind } = result;
    if (kind === 'swapped' && isModelLimited && current !== undefined) modelLimitedAt[current.uuid] = triedAt;
    if (kind === 'swapped') return kind;
    this.retrySwapAt = triedAt + REUSE_MS;
    if (kind === 'failed') await this.dropThresholds(requests);
    return { choice, isUnsure: true, refusal: result.kind === 'refused' ? result.reason : undefined };
  }

  private giveUpHopeless(requests: readonly TabRequest[], choice: Choice, now: number, book: AccountBook): void {
    const { waits, answers } = this.state;
    for (const request of requests.filter(({ id }) => waits[id] !== undefined)) {
      const blocked = this.heldBy(request, book);
      if (waits[request.id]?.blocked === undefined && blocked.length === 0) continue;
      const reset = earliest([choice.earliestReset, endOf(blocked)]);
      if (reset !== undefined && reset - now <= PATIENCE_MS) continue;
      keepAnswer(answers, request.id, { stepStartedAt: request.stepStartedAt, kind: 'giveUp', blocked });
      delete waits[request.id];
    }
  }

  private async readReleases(
    requests: readonly TabRequest[],
    book: AccountBook,
  ): Promise<{ releases: ReadonlyMap<TabRequest, Release>; isUnsure: boolean }> {
    const { poller, now } = this.parts;
    const { waits, readings, current } = this.state;
    const releases = new Map<TabRequest, Release>();
    const waiting = requests.filter(({ id }) => waits[id] !== undefined);
    if (waiting.length === 0) return { releases, isUnsure: false };
    const unknown = Object.values(waits).filter(({ blocked }) => blocked === undefined);
    const live = await poller.readLive(Math.max(0, ...unknown.map(({ seenAt }) => seenAt)));
    const usage = usageIn(live);
    if (usage !== undefined && current !== undefined) readings[current.uuid] = live;
    const thresholds = this.thresholds(book);
    for (const request of waiting) {
      const wait = waits[request.id];
      if (wait !== undefined && usage !== undefined) {
        const blocked = wait.blocked?.map(window => ({ ...window, endsAt: this.laterEnd(window, usage, thresholds) }));
        waits[request.id] = { ...wait, blocked: blocked ?? blockedWindows(request, usage, thresholds, now()) };
      }
      releases.set(request, releaseOf(this.heldBy(request, book), live, thresholds, now()));
    }
    return { releases, isUnsure: usage === undefined };
  }

  private laterEnd({ name, endsAt }: HeldWindow, usage: Usage, thresholds: Thresholds): number {
    const { percent, resetsAt } = usage[name] ?? {};
    return percent !== undefined && percent >= thresholds[name] ? (resetsAt ?? endsAt) : endsAt;
  }

  private continueReleased(requests: readonly TabRequest[], isReleased: (request: TabRequest) => boolean): TabRequest[] {
    for (const request of requests.filter(isReleased)) {
      this.continueTab(request, this.parts.now());
      delete this.state.waits[request.id];
    }
    return requests.filter(request => !isReleased(request));
  }

  private async dropThresholds(requests: readonly TabRequest[]): Promise<void> {
    for (const request of requests) if (request.reason === 'threshold') await this.parts.mailbox.finish(request);
  }

  private swapFor(requests: readonly TabRequest[], to: string, book: AccountBook): Promise<SwapResult> {
    const reason = requests.some(request => request.reason === 'limit') ? 'limit' : 'threshold';
    const percents = requests.flatMap(request => {
      const names = this.causeOf(request, book).map(({ name }) => name);
      return names.flatMap(name => request.usage[name]?.percent ?? []);
    });
    return this.parts.swap(to, reason, percents.length === 0 ? undefined : Math.max(...percents));
  }
}
