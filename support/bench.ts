import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { isOverThreshold, nextMove, type RateLimit, reportFile, requestFile, type TabReport, type TabRequest } from '../mod/hooks/exchange';
import type { AnthropicApi } from '../src/anthropic/oauth';
import { atomicReplacer, type FileReplacer } from '../src/claude/config';
import { Keychain, type SecurityRunner } from '../src/claude/keychain';
import type { LockTiming } from '../src/claude/locks';
import { type ClaudePlaces, claudePlaces, LOCK_NAMES } from '../src/claude/paths';
import type { ClaudeBinary } from '../src/claude/versions';
import { type Announcer, Engine } from '../src/engine/engine';
import type { EngineState } from '../src/engine/engineState';
import { StateDir } from '../src/engine/stateDir';
import { FakeSecurity } from './fakeSecurity';
import { fakeAccount, fakeLogin, temporaryDir } from './logins';

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
const CHECK_MS = 5_000;
const QUICK: LockTiming = { waitMs: 100, touchMs: 1_000, retryMs: 2 };

export interface Limits {
  readonly fiveHour?: readonly [percent: number | null, resetsAt?: number];
  readonly sevenDay?: readonly [percent: number | null, resetsAt?: number];
}

const iso = (at: number | undefined): string | undefined => (at === undefined ? undefined : new Date(at).toISOString());

export class FakeServer {
  readonly limits = new Map<string, Limits | number | 'offline'>();
  readonly expired = new Set<string>();
  readonly calls: { readonly what: 'usage' | 'profile' | 'refresh'; readonly owner: string }[] = [];

  readonly api: AnthropicApi = {
    userAgent: 'cc-relay/test',
    fetch: async (url, init = {}) => this.reply(String(url), init),
  };

  count(what: string, owner?: string): number {
    return this.calls.filter(call => call.what === what && (owner === undefined || call.owner === owner)).length;
  }

  private reply(url: string, init: RequestInit): Response {
    const text = `${(init.headers as Record<string, string>)['authorization'] ?? ''}${String(init.body ?? '')}`;
    const owner = /FAKE-(?:ACCESS|REFRESH)-([a-z]+)/.exec(text)?.[1] ?? '';
    const what = url.endsWith('/usage') ? 'usage' : url.endsWith('/profile') ? 'profile' : 'refresh';
    this.calls.push({ what, owner });
    const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status });
    const limits = this.limits.get(owner);
    if (limits === 'offline') throw new Error('닿지 않음');
    if (what === 'refresh') return json({ access_token: `FAKE-ACCESS-${owner}-next`, expires_in: 3_600 });
    if (this.expired.has(/FAKE-ACCESS-[a-z-]+/.exec(text)?.[0] ?? '')) return json({}, 401);
    if (what === 'profile') return json({ account: { uuid: `uuid-${owner}` } });
    if (typeof limits === 'number') return json({}, limits);
    const windowOf = (limit: Limits['fiveHour']): unknown =>
      limit === undefined ? null : { utilization: limit[0], resets_at: iso(limit[1]) ?? null };
    return json({ five_hour: windowOf(limits?.fiveHour), seven_day: windowOf(limits?.sevenDay) });
  }
}

export class Tab {
  sent = 0;
  private waitingFor: number | undefined;

  constructor(
    private readonly bench: Bench,
    readonly id: string,
  ) {}

  measure(limits: Limits, stepStartedAt = this.bench.now): void {
    const rateLimits = this.rateLimits(limits);
    const report: TabReport = { at: this.bench.now, version: '9.9.9', stepStartedAt, rateLimits };
    this.bench.write(reportFile(this.id), report);
    if (isOverThreshold(rateLimits, this.bench.state())) this.request({ reason: 'threshold', stepStartedAt, rateLimits });
  }

  hitLimit(limits: Limits = {}, stepStartedAt = this.bench.now): void {
    this.waitingFor = stepStartedAt;
    this.request({ reason: 'limit', stepStartedAt, rateLimits: this.rateLimits(limits) });
  }

  async typeByHand(): Promise<void> {
    this.waitingFor = undefined;
    await this.bench.dir.removeFile(requestFile(this.id));
  }

  follow(state: EngineState): void {
    if (this.waitingFor === undefined) return;
    const move = nextMove(this.id, this.waitingFor, state, this.bench.now);
    if (move === 'send') this.sent += 1;
    if (move === 'send' || move === 'stop') this.waitingFor = undefined;
  }

  get isWaiting(): boolean {
    return this.waitingFor !== undefined;
  }

  get hasRequest(): boolean {
    return existsSync(this.bench.dir.pathOf(requestFile(this.id)));
  }

  private request(request: TabRequest): void {
    this.bench.write(requestFile(this.id), request);
  }

  private rateLimits({ fiveHour, sevenDay }: Limits): RateLimit[] {
    const one = (kind: string, limit: Limits['fiveHour']): RateLimit[] =>
      limit === undefined ? [] : [{ kind, percentUsed: limit[0] as number, resetsAt: iso(limit[1]) }];
    return [...one('five_hour', fiveHour), ...one('seven_day', sevenDay)];
  }
}

export interface BenchOptions {
  readonly run?: (security: FakeSecurity) => SecurityRunner;
  readonly replacer?: FileReplacer;
  readonly announcer?: Announcer;
  readonly menuWaitMs?: number;
  readonly extensionBinary?: () => ClaudeBinary;
  readonly configDir?: string;
}

export class Bench {
  now = Date.parse('2026-12-22T00:00:00Z');
  readonly dir: StateDir;
  readonly server = new FakeServer();
  readonly security = new FakeSecurity();
  readonly places: ClaudePlaces;
  readonly binary: { version: string; file: string };
  engine: Engine;
  private readonly tabs: Tab[] = [];
  private readonly home = temporaryDir();

  constructor(private readonly options: BenchOptions = {}) {
    mkdirSync(path.join(this.home, '.claude'));
    this.places = claudePlaces({ USER: 'tester', CLAUDE_CONFIG_DIR: options.configDir }, this.home);
    this.dir = new StateDir(path.join(this.home, 'state'));
    this.binary = { version: '9.9.9', file: path.join(this.home, 'claude') };
    writeFileSync(this.binary.file, Object.values(LOCK_NAMES).join('\n'));
    this.engine = this.newEngine();
  }

  static async open(owners: readonly string[], options: BenchOptions = {}): Promise<Bench> {
    const bench = new Bench(options);
    const [live = '', ...idle] = owners;
    bench.signIn(live);
    for (const owner of owners) await bench.engine.registry.recordLogin(fakeAccount(owner), 'max');
    for (const owner of idle) bench.keep(owner);
    await bench.engine.lead();
    return bench;
  }

  newEngine(): Engine {
    const run = this.options.run?.(this.security) ?? this.security.run;
    return new Engine({
      state: this.dir,
      keychain: new Keychain(run),
      api: this.server.api,
      places: this.places,
      extensionBinary: this.options.extensionBinary ?? (() => undefined),
      terminalBinary: async () => this.binary,
      now: () => this.now,
      timing: QUICK,
      replacer: this.options.replacer ?? atomicReplacer,
      announcer: this.options.announcer,
      menuWait: { waitMs: this.options.menuWaitMs ?? 30_000, retryMs: 3 },
    });
  }

  async changeLeader(): Promise<void> {
    await this.engine.resign();
    this.engine = this.newEngine();
    await this.engine.lead();
  }

  signIn(owner: string, accessToken = `FAKE-ACCESS-${owner}`): void {
    this.setLiveLogin(owner, accessToken);
    const config = { first: 1, oauthAccount: fakeAccount(owner), last: '끝' };
    writeFileSync(this.places.configFile, JSON.stringify(config, null, 2), { mode: 0o600 });
  }

  setLiveLogin(owner: string, accessToken = `FAKE-ACCESS-${owner}`): void {
    const value = { mcpOAuth: { server: 'FAKE-MCP' }, claudeAiOauth: { ...fakeLogin(owner), accessToken } };
    this.security.items.set(this.liveKey, JSON.stringify(value));
  }

  keep(owner: string): void {
    this.security.items.set(FakeSecurity.key('cc-relay', `uuid-${owner}`), JSON.stringify({ claudeAiOauth: fakeLogin(owner) }));
  }

  get liveKey(): string {
    return FakeSecurity.key(this.places.credentialService, this.places.credentialAccount);
  }

  get liveOwner(): string {
    const item = JSON.parse(this.security.items.get(this.liveKey) ?? '{}') as { claudeAiOauth?: { subscriptionType?: string } };
    const config = JSON.parse(readFileSync(this.places.configFile, 'utf8')) as { oauthAccount: { accountUuid: string } };
    const owner = item.claudeAiOauth?.subscriptionType ?? '없음';
    return config.oauthAccount.accountUuid === `uuid-${owner}` ? owner : '섞임';
  }

  get swaps(): Record<string, unknown>[] {
    const file = this.dir.pathOf('swap-log.jsonl');
    if (!existsSync(file)) return [];
    return readFileSync(file, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line) as Record<string, unknown>);
  }

  state(): EngineState {
    const file = this.dir.pathOf('state.json');
    return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as EngineState) : ({ waits: {}, answers: {} } as unknown as EngineState);
  }

  write(name: string, value: unknown): void {
    const file = this.dir.pathOf(name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(value));
  }

  tab(id: string): Tab {
    const tab = new Tab(this, id);
    this.tabs.push(tab);
    return tab;
  }

  async tick(ms = CHECK_MS): Promise<void> {
    this.now += ms;
    await this.engine.tick();
    for (const tab of this.tabs) tab.follow(this.state());
  }

  async pass(ms: number, step = MINUTE): Promise<void> {
    const end = this.now + ms;
    while (this.now < end) await this.tick(Math.min(step, end - this.now));
  }
}
