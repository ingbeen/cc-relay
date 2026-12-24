import type { On, PromptOrigin, SessionRateLimit } from 'claude-code';
import { describe, type Engine, expect, mock, type MockClock, test } from 'claude-code/testing';
import type { Kept } from '../types';

const HOME = '/home/tester';
const ROOT = `${HOME}/Library/Application Support/cc-relay`;
const DOC = '/work/plan/handoff.md';
const NEXT_PROMPT = `\`${DOC}\` 를 읽고 다음 단계를 진행하자`;
const TOOL = 'mcp__cc-relay__handoff';
const T0 = 1_800_000_000_000;
const CHECK = 5_000;
const PERSON: PromptOrigin = { kind: 'sdk' };

type Json = Record<string, unknown>;

const five = (percentUsed: number): SessionRateLimit[] => [{ kind: 'five_hour', percentUsed, resetsAt: '2027-01-15T10:00:00.000Z' }];

class Session {
  readonly files = new Map<string, string>([[DOC, '# 인계서']]);
  readonly prompts: { text: string; asUser?: boolean }[] = [];
  readonly commands: string[] = [];
  readonly lines: string[] = [];
  readonly clock: MockClock;
  id = 'tab-1';
  percent: number | undefined = 10;
  rateLimits: SessionRateLimit[] = five(10);
  verdict: Json = { decision: 'ask' };
  isClearRefused = false;
  isSubmitDropped = false;
  isDiskFull = false;
  slowWord = '';
  private readonly times = new Map<string, number>();
  private readonly held = new Map<string, { readonly value: unknown; readonly doesLast: boolean }>();
  private writes = 0;
  private turns = 0;

  constructor(
    readonly $: Engine,
    on: On,
    kept?: Kept,
    env: Readonly<Record<string, string>> = {},
  ) {
    this.clock = mock.clock(on, { now: T0 });
    mock.env(on, { HOME, ...env });
    if (kept !== undefined) this.held.set('kept', { value: kept, doesLast: false });
    on('state.get', (_, { key }) => ({ value: { value: this.held.get(key)?.value, version: 1 } as never }));
    on('state.set', (_, { key, value, lasts }) => {
      this.held.set(key, { value, doesLast: lasts === 'transcript' });
      return { value: { isSet: true, version: 1 } };
    });
    on('session.id', () => ({ value: this.id }));
    on('session.version', () => ({ value: { version: '9.9.9', base: '9.9.9', builtAt: '' } as never }));
    on('session.usage', () => ({ value: { startedAt: T0, context: this.context, rateLimits: this.rateLimits } }));
    on('fs.exists', (_, { path }) => ({ value: this.files.has(path) }));
    on('fs.stat', (_, { path }) => {
      if (!this.files.has(path)) throw new Error('없음');
      return { value: { kind: 'file', size: 1, mtimeMs: this.times.get(path) ?? 0, isLink: false } };
    });
    on('fs.read', (_, { path }) => ({ value: this.files.get(path) ?? '' }));
    on('fs.write', async (_, e) => {
      if (this.isDiskFull) throw new Error('쓰지 못함');
      if (this.slowWord !== '' && e.text.includes(this.slowWord)) await this.clock.sleep(1_000);
      this.put(e.path, e.text);
      return { value: undefined };
    });
    on('fs.rename', (_, { from, to }) => {
      this.put(to, this.files.get(from) ?? '');
      this.files.delete(from);
      return { value: undefined };
    });
    on('fs.remove', (_, { path }) => {
      this.files.delete(path);
      return { value: undefined };
    });
    on('tool.register', (_, { name }) => ({ value: { tool: `mcp__cc-relay__${name}` } as never }));
    on('ui.log', (_, { text }) => {
      this.lines.push(text);
      return { value: undefined };
    });
    on('prompt.submit', (_, e) => {
      if (e.origin.kind !== 'plugin') return { text: e.text };
      if (this.isSubmitDropped) return { drop: '멈춤' };
      this.prompts.push(e.origin.asUser ? { text: e.text, asUser: true } : { text: e.text });
      return { text: e.text };
    });
    on('command.run', async (_, { command }) => {
      this.commands.push(command);
      if (!this.isClearRefused) await this.end('clear');
      return {};
    });
    on('session.start', (_, e) => ({ cwd: e.cwd }));
    on('session.end', (_, e) => ({ sessionId: e.sessionId }));
    on('session.measure', (_, e) => ({ changed: e.changed }));
    on('classic.StopFailure', () => ({}));
    on('turn.start', (_, e) => ({ turnId: e.turnId }));
    on('turn.complete', (_, e) => ({ text: e.answer }));
    on('tool.check', () => this.verdict as never);
    on('tool.call', () => ({ result: {} }));
  }

  get context(): { window: number; percent?: number } {
    return { window: 1_000_000, ...(this.percent === undefined ? {} : { percent: this.percent }) };
  }

  put(path: string, text: string): void {
    this.files.set(path, text);
    this.writes += 1;
    this.times.set(path, this.writes);
  }

  engine(change: Json = {}): void {
    const current = { uuid: 'uuid-a', name: '개인', thresholds: { fiveHour: 95, sevenDay: 90 } };
    this.put(`${ROOT}/state.json`, JSON.stringify({ format: 1, current, handoffPercent: 50, waits: {}, answers: {}, ...change }));
  }

  json(name: string): Json | undefined {
    const text = this.files.get(`${ROOT}/${name}`);
    return text === undefined ? undefined : (JSON.parse(text) as Json);
  }

  get request(): Json | undefined {
    return this.json(`requests/${this.id}.json`);
  }

  get report(): Json | undefined {
    return this.json(`sessions/${this.id}.json`);
  }

  async open(): Promise<void> {
    await this.$.session.start({ cwd: '/work', surface: null, isInteractive: false });
    await this.clock.settle();
  }

  async end(reason: 'clear' | 'other'): Promise<void> {
    const sessionId = this.id;
    await this.$.session.end({ reason, sessionId, resume: { id: sessionId } as never });
    if (reason !== 'clear') return;
    this.id = `${sessionId}-next`;
    this.forget(({ doesLast }) => doesLast);
  }

  async reopen(): Promise<void> {
    await this.end('other');
    this.forget(({ doesLast }) => !doesLast);
    await this.open();
  }

  private forget(isGone: (entry: { readonly doesLast: boolean }) => boolean): void {
    for (const [key, entry] of this.held) if (isGone(entry)) this.held.delete(key);
  }

  async type(text: string, origin: PromptOrigin = PERSON, isMeta?: true): Promise<void> {
    await this.$.prompt.submit({ text, origin, wait: false, ...(isMeta === undefined ? {} : { isMeta }) });
  }

  async startTurn(): Promise<string> {
    this.turns += 1;
    const turnId = `turn-${this.turns}`;
    await this.$.turn.start({ text: '', turnId });
    return turnId;
  }

  async step(turnId: string, agentId?: string): Promise<void> {
    const stream = this.$.turn.step({ turnId, index: 0, model: 'm', messageCount: 1, ...(agentId === undefined ? {} : { agentId }) });
    for await (const _ of stream);
  }

  async completeTurn(turnId: string, reason: 'answer' | 'aborted' | 'error' = 'answer'): Promise<void> {
    await this.$.turn.complete({ turnId, reason, answer: '', durationMs: 1, isAborted: reason === 'aborted' } as never);
  }

  async endTurn(turnId: string, reason: 'answer' | 'aborted' | 'error' = 'answer'): Promise<void> {
    await this.completeTurn(turnId, reason);
    await this.clock.advance(100);
  }

  async turn(reason: 'answer' | 'aborted' | 'error' = 'answer'): Promise<void> {
    const turnId = await this.startTurn();
    await this.step(turnId);
    await this.endTurn(turnId, reason);
  }

  async measure(rateLimits: SessionRateLimit[]): Promise<void> {
    this.rateLimits = rateLimits;
    await this.$.session.measure({ context: this.context, rateLimits, changed: ['rateLimits'] });
  }

  async hitLimit(): Promise<number> {
    const turnId = await this.startTurn();
    const stepStartedAt = this.clock.now();
    await this.step(turnId);
    await this.clock.advance(300);
    await this.step('turn-of-agent', 'agent-1');
    await this.clock.advance(300);
    await this.measure(five(100));
    await this.$.classic.StopFailure({ error: 'rate_limit' });
    await this.endTurn(turnId, 'error');
    return stepStartedAt;
  }

  answer(stepStartedAt: number, change: Json): void {
    this.engine({ answers: { [this.id]: { stepStartedAt, ...change } } });
  }

  handoff(doc: unknown = DOC, agentId?: string): Promise<{ deny?: string }> {
    const call = { tool: TOOL, tool_use_id: 'use-1', doc, ...(agentId === undefined ? {} : { agentId }) };
    return this.$.tool.run(call as never) as Promise<{ deny?: string }>;
  }

  async otherTool(agentId?: string): Promise<void> {
    await this.$.tool.call({ tool: 'Bash', command: 'ls', ...(agentId === undefined ? {} : { agentId }) });
  }
}

function tab(name: string, body: (session: Session) => Promise<void>, kept?: Kept, env?: Readonly<Record<string, string>>): void {
  test(name, async ($, on) => {
    on('turn.step', async function* (_, e) {
      yield { kind: 'text', index: 0, text: '답' };
      return { turnId: e.turnId, index: e.index, answer: '답', toolUses: [], stopReason: 'end_turn', usage: null };
    });
    const session = new Session($, on, kept, env);
    session.engine();
    await body(session);
  });
}

describe('측정', () => {
  tab('탭의 값을 판 · 시각 · 요청 시작 시각과 함께 적고, 임계 아래면 교체를 요청하지 않는다', async session => {
    await session.open();
    expect(session.report).toEqual({ at: T0, version: '9.9.9', rateLimits: [] });
    const turnId = await session.startTurn();
    await session.step(turnId);
    await session.clock.advance(2_000);
    await session.measure(five(94.9));
    expect(session.report).toEqual({ at: T0 + 2_000, version: '9.9.9', contextPercent: 10, stepStartedAt: T0, rateLimits: five(94.9) });
    expect(session.request).toBeUndefined();
  });

  tab('5시간이나 주간이 지금 계정의 임계에 닿으면 교체를 요청한다', async session => {
    await session.open();
    await session.turn();
    await session.measure([{ kind: 'seven_day', percentUsed: 90 }]);
    expect(session.request).toEqual({ reason: 'threshold', stepStartedAt: T0, rateLimits: [{ kind: 'seven_day', percentUsed: 90 }] });
    await session.measure(five(95));
    expect(session.request).toEqual({ reason: 'threshold', stepStartedAt: T0, rateLimits: five(95) });
  });

  tab('임계가 없는 창(지출 한도 등)으로는 요청하지 않는다', async session => {
    await session.open();
    await session.turn();
    await session.measure([{ kind: 'spend_limit', percentUsed: 100 }]);
    expect(session.request).toBeUndefined();
  });

  tab('확장의 상태가 없거나 모르는 판이면 아무것도 적지 않는다', async session => {
    session.files.delete(`${ROOT}/state.json`);
    await session.open();
    await session.turn();
    await session.measure(five(99));
    session.engine({ format: 2 });
    await session.measure(five(99));
    expect([...session.files.keys()]).toEqual([DOC, `${ROOT}/state.json`]);
  });

  for (const [name, value] of [['CLAUDE_CODE_OAUTH_TOKEN', 'FAKE'], ['CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR', '3']] as const) {
    tab(`${name} 의 토큰으로 도는 세션은 이 맥의 로그인을 쓰지 않으므로 적지도 요청하지도 않는다`, async session => {
      await session.open();
      await session.hitLimit();
      expect([session.report, session.request]).toEqual([undefined, undefined]);
    }, undefined, { [name]: value });
  }

  tab('토큰 변수가 비어 있으면 이 맥의 로그인으로 도는 세션이다', async session => {
    await session.open();
    await session.hitLimit();
    expect(session.request?.['reason']).toBe('limit');
  }, undefined, { CLAUDE_CODE_OAUTH_TOKEN: '', CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR: '', CLAUDE_CONFIG_DIR: '' });

  tab('엔진과 다른 설정 폴더로 로그인한 세션은 적지도 요청하지도 않고, 같은 폴더면 요청한다', async session => {
    await session.open();
    await session.turn();
    await session.measure(five(99));
    await session.hitLimit();
    expect([session.report, session.request]).toEqual([undefined, undefined]);
    session.engine({ configDir: '/other' });
    await session.hitLimit();
    expect([session.report, session.request]).toEqual([undefined, undefined]);
    session.engine({ configDir: '/live' });
    await session.hitLimit();
    expect(session.request?.['reason']).toBe('limit');
  }, undefined, { CLAUDE_CONFIG_DIR: '/live' });

  tab('엔진이 다른 설정 폴더를 다루면, 변수가 없는 세션도 적지 않는다', async session => {
    session.engine({ configDir: '/other' });
    await session.open();
    await session.hitLimit();
    expect([session.report, session.request]).toEqual([undefined, undefined]);
  });

  tab('쓰지 못하면 한 번만 알린다', async session => {
    await session.open();
    session.isDiskFull = true;
    await session.turn();
    await session.measure(five(20));
    await session.measure(five(99));
    expect(session.lines).toHaveLength(1);
    expect(session.lines[0]).toContain('상태 폴더에 쓰지 못했습니다');
  });
});

test('답을 기다리는 앞선 요청이 있으면 그 요청의 시작 시각으로 적는다 — 교체 앞 계정의 값을 새 계정의 것으로 보지 않는다', async ($, on) => {
  const release = new Map<string, () => void>();
  on('turn.step', async function* (_, e) {
    await new Promise<void>(resolve => release.set(e.agentId ?? 'main', resolve));
    yield { kind: 'text', index: 0, text: '답' };
    return { turnId: e.turnId, index: e.index, answer: '답', toolUses: [], stopReason: 'end_turn', usage: null };
  });
  const session = new Session($, on);
  session.engine();
  await session.open();
  const old = session.step('turn-a', 'agent-1');
  await session.clock.advance(20_000);
  const fresh = session.step('turn-m');
  await session.clock.settle();
  release.get('main')?.();
  await fresh;
  await session.measure(five(96));
  expect(session.report?.['stepStartedAt']).toBe(T0);
  release.get('agent-1')?.();
  await old;
  await session.measure(five(97));
  expect(session.report?.['stepStartedAt']).toBe(T0);
  const next = session.step('turn-m');
  await session.clock.settle();
  release.get('main')?.();
  await next;
  await session.measure(five(3));
  expect(session.report?.['stepStartedAt']).toBe(T0 + 20_000);
});

test('답 없이 끝난 요청은 뒤의 측정을 붙잡지 않는다', async ($, on) => {
  let isBroken = true;
  on('turn.step', async function* (_, e) {
    if (isBroken) return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: null, usage: null };
    yield { kind: 'text', index: 0, text: '답' };
    return { turnId: e.turnId, index: e.index, answer: '답', toolUses: [], stopReason: 'end_turn', usage: null };
  });
  const session = new Session($, on);
  session.engine();
  await session.open();
  await session.step('turn-1');
  isBroken = false;
  await session.clock.advance(20_000);
  await session.step('turn-2');
  await session.measure(five(96));
  expect(session.report?.['stepStartedAt']).toBe(T0 + 20_000);
});

describe('한도 오류로 멈춘 탭', () => {
  tab('그 오류를 낸 요청의 시작 시각과 마지막 값으로 요청하고, 뒤이은 측정이 덮지 않는다', async session => {
    await session.open();
    await session.turn();
    await session.clock.advance(1_000);
    const stepStartedAt = await session.hitLimit();
    const expected = { reason: 'limit', stepStartedAt, rateLimits: five(100) };
    expect(session.request).toEqual(expected);
    await session.measure(five(100));
    expect(session.request).toEqual(expected);
  });

  tab('앞서 시작한 임계 요청의 쓰기가 늦어도 한도 요청이 남는다', async session => {
    await session.open();
    await session.turn();
    session.slowWord = 'threshold';
    const measuring = session.measure(five(100));
    const failing = session.$.classic.StopFailure({ error: 'rate_limit' });
    await session.clock.advance(2_000);
    await Promise.all([measuring, failing]);
    expect(session.request?.['reason']).toBe('limit');
  });

  tab('서브에이전트의 한도 오류나 다른 오류로는 요청하지 않는다', async session => {
    await session.open();
    await session.turn();
    await session.$.classic.StopFailure({ error: 'rate_limit', agent_id: 'agent-1' });
    await session.$.classic.StopFailure({ error: 'overloaded' });
    expect(session.request).toBeUndefined();
  });

  tab('«계속»은 답의 시각이 지난 뒤 한 번만 간다', async session => {
    await session.open();
    const stepStartedAt = await session.hitLimit();
    session.answer(stepStartedAt, { kind: 'continue', after: session.clock.now() + 12_000 });
    await session.clock.advance(2 * CHECK);
    expect(session.prompts).toEqual([]);
    await session.clock.advance(CHECK);
    expect(session.prompts).toEqual([{ text: '계속' }]);
    await session.clock.advance(10 * CHECK);
    expect(session.prompts).toHaveLength(1);
  });

  tab('다른 탭의 답이나 앞선 멈춤의 답은 따르지 않는다', async session => {
    await session.open();
    const stepStartedAt = await session.hitLimit();
    session.answer(stepStartedAt - 1, { kind: 'continue', after: 0 });
    await session.clock.advance(2 * CHECK);
    session.engine({ answers: { 'tab-2': { stepStartedAt, kind: 'continue', after: 0 } } });
    await session.clock.advance(2 * CHECK);
    expect(session.prompts).toEqual([]);
  });

  tab('엔진이 그만두면 보내지 않고, 다음 측정부터 다시 임계를 본다', async session => {
    await session.open();
    const stepStartedAt = await session.hitLimit();
    session.answer(stepStartedAt, { kind: 'giveUp', blocked: [] });
    await session.clock.advance(2 * CHECK);
    session.answer(stepStartedAt, { kind: 'continue', after: 0 });
    await session.clock.advance(2 * CHECK);
    expect(session.prompts).toEqual([]);
    await session.measure(five(96));
    expect(session.request?.['reason']).toBe('threshold');
  });

  tab('이어 간 뒤 다시 멈추면 새로 기다려 한 번 더 보낸다', async session => {
    await session.open();
    session.answer(await session.hitLimit(), { kind: 'continue', after: 0 });
    await session.clock.advance(CHECK);
    const again = await session.hitLimit();
    expect(session.request?.['stepStartedAt']).toBe(again);
    await session.clock.advance(CHECK);
    expect(session.prompts).toHaveLength(1);
    session.answer(again, { kind: 'continue', after: 0 });
    await session.clock.advance(CHECK);
    expect(session.prompts).toHaveLength(2);
  });

  tab('그 사이 사람이 입력하면 요청을 지우고 보내지 않는다', async session => {
    await session.open();
    const stepStartedAt = await session.hitLimit();
    await session.type('내가 이어 할게');
    expect(session.request).toBeUndefined();
    session.answer(stepStartedAt, { kind: 'continue', after: 0 });
    await session.clock.advance(2 * CHECK);
    expect(session.prompts).toEqual([]);
  });

  tab('그만둔 요청은 교체 요청으로 남되, 사람이 그 탭에서 이어 가거나 세션이 끝나면 지운다', async session => {
    await session.open();
    for (const leave of [() => session.type('다시'), () => session.end('other')]) {
      session.answer(await session.hitLimit(), { kind: 'giveUp', blocked: [] });
      await session.clock.advance(CHECK);
      expect(session.request?.['reason']).toBe('limit');
      await leave();
      expect(session.request).toBeUndefined();
    }
  });

  tab('그만둔 뒤 새로 낸 임계 요청은 사람이 입력해도 둔다', async session => {
    await session.open();
    session.answer(await session.hitLimit(), { kind: 'giveUp', blocked: [] });
    await session.clock.advance(CHECK);
    await session.turn();
    await session.measure(five(96));
    await session.type('다시');
    expect(session.request?.['reason']).toBe('threshold');
  });

  tab('사람이 아닌 입력(작업 알림 · 엔진이 넣은 알림)은 기다림을 끄지 않는다', async session => {
    await session.open();
    const stepStartedAt = await session.hitLimit();
    await session.type('끝났습니다', { kind: 'task-notification' });
    await session.type('전달했습니다', { kind: 'unclassified' }, true);
    session.answer(stepStartedAt, { kind: 'continue', after: 0 });
    await session.clock.advance(CHECK);
    expect(session.prompts).toEqual([{ text: '계속' }]);
  });

  tab('엔진이 받지 않으면 요청을 다시 쓰고, 확인 120번(10분) 뒤에 그만둔다', async session => {
    await session.open();
    const stepStartedAt = await session.hitLimit();
    session.files.delete(`${ROOT}/requests/tab-1.json`);
    await session.clock.advance(CHECK);
    expect(session.request).toEqual({ reason: 'limit', stepStartedAt, rateLimits: five(100) });
    session.engine({ waits: { 'tab-1': { stepStartedAt } } });
    await session.clock.advance(200 * CHECK);
    expect(session.request).toBeDefined();
    session.engine();
    await session.clock.advance(119 * CHECK);
    expect(session.request).toBeDefined();
    await session.clock.advance(CHECK);
    expect(session.request).toBeUndefined();
    session.answer(stepStartedAt, { kind: 'continue', after: 0 });
    await session.clock.advance(CHECK);
    expect(session.prompts).toEqual([]);
  });

  tab('다시 멈추면 10분을 처음부터 센다', async session => {
    await session.open();
    await session.hitLimit();
    await session.clock.advance(100 * CHECK);
    await session.type('다시');
    await session.hitLimit();
    await session.clock.advance(100 * CHECK);
    expect(session.request).toBeDefined();
  });

  tab('세션이 끝나면 자기 요청을 지운다', async session => {
    await session.open();
    await session.hitLimit();
    await session.end('other');
    expect(session.request).toBeUndefined();
  });

  tab('임계 요청은 세션이 끝나도 둔다', async session => {
    await session.open();
    await session.turn();
    await session.measure(five(96));
    await session.end('other');
    expect(session.request?.['reason']).toBe('threshold');
  });

  tab('보내지 못하면 직접 보내라고 알린다', async session => {
    await session.open();
    session.isSubmitDropped = true;
    session.answer(await session.hitLimit(), { kind: 'continue', after: 0 });
    await session.clock.advance(CHECK);
    expect(session.lines).toEqual(['자동으로 보내지 못했습니다 — 직접 보내세요: 계속']);
  });

  const waiting = { stepStartedAt: T0 - 60_000, rateLimits: five(100) };
  tab(
    'mod 가 다시 실려도 기다림이 이어진다',
    async session => {
      session.answer(waiting.stepStartedAt, { kind: 'continue', after: 0 });
      await session.open();
      await session.clock.advance(CHECK);
      expect(session.prompts).toEqual([{ text: '계속' }]);
    },
    { waiting, isRelayed: false },
  );
});

describe('교체 기록 줄', () => {
  const swap = { at: T0 + 1, from: { uuid: 'uuid-a', name: '개인' }, to: { uuid: 'uuid-b', name: '둘째' }, reason: 'threshold', percent: 96 };
  const LINE = '계정 교체 개인 → 둘째 (임계 96%)';

  tab('돌고 있는 탭에 한 줄만 남긴다', async session => {
    await session.open();
    await session.startTurn();
    session.engine({ lastSwap: swap });
    await session.clock.advance(3 * CHECK);
    expect(session.lines).toEqual([LINE]);
  });

  tab('쉬는 탭에는 남기지 않고, 교체를 요청한 탭이면 쉬고 있어도 남긴다', async session => {
    await session.open();
    session.engine({ lastSwap: swap });
    await session.clock.advance(CHECK);
    expect(session.lines).toEqual([]);
    await session.turn();
    await session.measure(five(96));
    session.engine({ lastSwap: { ...swap, at: T0 + 2, reason: 'limit', percent: undefined } });
    await session.clock.advance(CHECK);
    session.engine({ lastSwap: { ...swap, at: T0 + 3 } });
    await session.clock.advance(CHECK);
    expect(session.lines).toEqual(['계정 교체 개인 → 둘째 (한도 오류)']);
  });

  tab('탭을 열기 전의 교체는 남기지 않는다', async session => {
    session.engine({ lastSwap: swap });
    await session.open();
    await session.startTurn();
    await session.clock.advance(2 * CHECK);
    expect(session.lines).toEqual([]);
  });

  tab('처음 읽은 상태에 이미 있던 교체는 남기지 않는다', async session => {
    session.files.delete(`${ROOT}/state.json`);
    await session.open();
    await session.startTurn();
    session.engine({ lastSwap: swap });
    await session.clock.advance(CHECK);
    expect(session.lines).toEqual([]);
    session.engine({ lastSwap: { ...swap, at: T0 + 2 } });
    await session.clock.advance(CHECK);
    expect(session.lines).toEqual([LINE]);
  });
});

describe('다른 로그인으로 도는 세션의 교체 기록 줄', () => {
  const swap = { from: { uuid: 'uuid-a', name: '개인' }, to: { uuid: 'uuid-b', name: '둘째' }, reason: 'threshold', percent: 96 };
  for (const [name, value] of [['CLAUDE_CODE_OAUTH_TOKEN', 'FAKE'], ['CLAUDE_CONFIG_DIR', '/live']] as const) {
    tab(`${name} 로 도는 세션에는 남기지 않는다`, async session => {
      await session.open();
      await session.startTurn();
      session.engine({ lastSwap: { ...swap, at: T0 + 1 } });
      await session.clock.advance(CHECK);
      session.engine({ lastSwap: { ...swap, at: T0 + 2 } });
      await session.clock.advance(CHECK);
      expect(session.lines).toEqual([]);
    }, undefined, { [name]: value });
  }
});

describe('인계 요청', () => {
  const ASK = { text: '[cc-relay] 맥락 50% — 인계 기준에 닿았습니다. 인계 문서를 갱신하고, handoff 도구 설명의 조건을 모두 채우면 그 도구를 부르세요. 물을 것이 있으면 부르지 말고 물으세요.' };

  tab('기준 아래에서는 없고, 기준에 닿은 턴이 끝난 뒤 한 번만 간다', async session => {
    await session.open();
    session.percent = 49;
    await session.turn();
    expect(session.prompts).toEqual([]);
    session.percent = 50;
    const turnId = await session.startTurn();
    await session.step(turnId);
    await session.measure(five(10));
    expect(session.prompts).toEqual([]);
    await session.endTurn(turnId);
    expect(session.prompts).toEqual([ASK]);
    await session.turn();
    expect(session.prompts).toHaveLength(1);
  });

  tab('기준을 바꾸면 바꾼 값을 따르고, 한 대화에서는 맥락이 줄었다가 다시 닿아도 한 번만 보낸다', async session => {
    session.engine({ handoffPercent: 30 });
    await session.open();
    session.percent = 29;
    await session.turn();
    expect(session.prompts).toEqual([]);
    for (const percent of [30, 12, 31]) {
      session.percent = percent;
      await session.turn();
    }
    expect(session.prompts.map(({ text }) => text.slice(0, 17))).toEqual(['[cc-relay] 맥락 30%']);
  });

  tab('한도 오류나 중단으로 끝난 턴에는 미루고, 다음 턴이 정상으로 끝나면 보낸다', async session => {
    await session.open();
    session.percent = 50;
    await session.hitLimit();
    await session.turn('aborted');
    expect(session.prompts).toEqual([]);
    await session.turn();
    expect(session.prompts).toEqual([ASK]);
  });

  tab('서브에이전트의 턴이 끝난 것으로는 보내지 않는다', async session => {
    await session.open();
    session.percent = 50;
    await session.$.turn.complete({ turnId: 'a', agentId: 'agent-1', reason: 'answer', answer: '', durationMs: 1, isAborted: false } as never);
    await session.clock.advance(100);
    expect(session.prompts).toEqual([]);
  });

  tab('확장의 상태가 없거나 맥락을 모르면 보내지 않는다', async session => {
    await session.open();
    session.percent = undefined;
    await session.turn();
    session.percent = 80;
    session.files.delete(`${ROOT}/state.json`);
    await session.turn();
    expect(session.prompts).toEqual([]);
  });

  tab('턴이 끝나자마자 다른 턴이 시작되면 그 턴이 끝난 뒤에 보낸다', async session => {
    await session.open();
    session.percent = 50;
    await session.completeTurn(await session.startTurn());
    const turnId = await session.startTurn();
    await session.clock.advance(1_000);
    expect(session.prompts).toEqual([]);
    await session.endTurn(turnId);
    expect(session.prompts).toEqual([ASK]);
  });

  tab('사람이 /clear 한 새 대화에서는 다시 보낸다', async session => {
    await session.open();
    session.percent = 50;
    await session.turn();
    await session.end('clear');
    await session.turn();
    expect(session.prompts).toEqual([ASK, ASK]);
  });

  tab('창을 다시 불러오거나 대화를 다시 열어도 같은 대화에는 다시 보내지 않는다', async session => {
    await session.open();
    session.percent = 50;
    await session.turn();
    await session.reopen();
    await session.turn();
    expect(session.prompts).toEqual([ASK]);
    await session.end('clear');
    await session.turn();
    await session.reopen();
    await session.turn();
    expect(session.prompts).toEqual([ASK, ASK]);
  });

  tab('보내지 못했으면 다음 턴 뒤에 다시 보낸다', async session => {
    await session.open();
    session.percent = 50;
    session.isSubmitDropped = true;
    await session.turn();
    session.isSubmitDropped = false;
    await session.turn();
    expect(session.prompts).toEqual([ASK]);
  });
});

describe('넘김', () => {
  async function marked(session: Session): Promise<string> {
    await session.open();
    session.percent = 60;
    await session.turn();
    session.prompts.length = 0;
    const turnId = await session.startTurn();
    await session.step(turnId);
    expect(await session.handoff()).toMatchObject({ result: expect.stringContaining('넘김 표지를 남겼습니다') });
    return turnId;
  }

  tab('표지를 남긴 턴이 끝나면 /clear 뒤 공통 프롬프트를 사용자 이름으로 한 번 보낸다', async session => {
    const turnId = await marked(session);
    expect(session.commands).toEqual([]);
    await session.endTurn(turnId);
    expect(session.commands).toEqual(['clear']);
    expect(session.prompts).toEqual([{ text: NEXT_PROMPT, asUser: true }]);
    session.percent = 5;
    await session.turn();
    expect(session.commands).toHaveLength(1);
  });

  tab('표지 뒤에 다른 도구를 쓰면 넘기지 않고, 다시 부르면 넘긴다', async session => {
    const turnId = await marked(session);
    await session.otherTool();
    await session.endTurn(turnId);
    expect(session.commands).toEqual([]);
    const again = await session.startTurn();
    await session.handoff();
    await session.endTurn(again);
    expect(session.commands).toEqual(['clear']);
  });

  tab('서브에이전트의 도구 호출은 표지를 지우지 않는다', async session => {
    const turnId = await marked(session);
    await session.otherTool('agent-1');
    await session.endTurn(turnId);
    expect(session.commands).toEqual(['clear']);
  });

  tab('턴이 중단되거나 오류로 끝나면 넘기지 않는다', async session => {
    await session.endTurn(await marked(session), 'aborted');
    const turnId = await session.startTurn();
    await session.handoff();
    await session.endTurn(turnId, 'error');
    await session.turn();
    expect(session.commands).toEqual([]);
  });

  tab('사람이 새로 입력하면 넘기지 않는다', async session => {
    const turnId = await marked(session);
    await session.type('잠깐');
    await session.endTurn(turnId);
    expect(session.commands).toEqual([]);
  });

  tab('턴이 끝나자마자 다른 턴이 시작되면 넘기지 않는다', async session => {
    await session.completeTurn(await marked(session));
    await session.startTurn();
    await session.clock.advance(1_000);
    expect(session.commands).toEqual([]);
  });

  tab('사람이 방금 쓴 글을 읽기 전에 부른 넘김은 거절하고, 읽은 뒤에 부르면 넘긴다', async session => {
    await session.open();
    session.percent = 60;
    await session.type('시작');
    const turnId = await session.startTurn();
    await session.step(turnId);
    await session.type('이것도 봐 줘');
    expect((await session.handoff()).deny).toContain('방금 쓴 글');
    await session.step(turnId, 'agent-1');
    expect((await session.handoff()).deny).toContain('방금 쓴 글');
    await session.step(turnId);
    expect((await session.handoff()).deny).toBeUndefined();
    await session.endTurn(turnId);
    expect(session.commands).toEqual(['clear']);
  });

  tab('엔진이 넣은 알림은 표지를 지우지 않는다', async session => {
    const turnId = await marked(session);
    await session.type('전달했습니다', { kind: 'unclassified' }, true);
    await session.endTurn(turnId);
    expect(session.commands).toEqual(['clear']);
  });

  tab('/clear 가 되지 않으면 보내지 않고 알린다', async session => {
    session.isClearRefused = true;
    await session.endTurn(await marked(session));
    expect(session.prompts).toEqual([]);
    expect(session.lines).toEqual([`/clear 를 돌리지 못했습니다 — 새 세션을 열어 직접 보내세요: ${NEXT_PROMPT}`]);
  });

  tab('공통 프롬프트를 보내지 못하면 알린다', async session => {
    const turnId = await marked(session);
    session.isSubmitDropped = true;
    await session.endTurn(turnId);
    expect(session.lines).toEqual([`자동으로 보내지 못했습니다 — 직접 보내세요: ${NEXT_PROMPT}`]);
  });

  tab('넘긴 세션이 이미 기준 이상으로 시작하면 인계 요청 없이 기록 줄만 남긴다', async session => {
    await session.endTurn(await marked(session));
    session.prompts.length = 0;
    session.percent = undefined;
    await session.step('turn-of-agent', 'agent-1');
    for (const percent of [60, 60, 10, 60]) {
      session.percent = percent;
      await session.turn();
    }
    expect(session.prompts).toEqual([]);
    expect(session.lines).toEqual([
      '인계 기준이 새 세션의 시작 맥락보다 낮습니다 — 이 대화는 자동으로 넘기지 않습니다. 메뉴의 «맥락 인계 기준»을 올리세요',
    ]);
  });

  tab('기준 이상으로 시작한 넘긴 세션은 다시 열어도 인계 요청을 받지 않는다', async session => {
    await session.endTurn(await marked(session));
    session.prompts.length = 0;
    await session.turn();
    await session.reopen();
    await session.turn();
    expect(session.prompts).toEqual([]);
    expect(session.lines).toHaveLength(1);
  });

  tab('넘긴 세션이 기준 아래로 시작했으면 첫 턴 안에서 기준을 넘어도 인계 요청이 간다', async session => {
    await session.endTurn(await marked(session));
    session.prompts.length = 0;
    session.percent = 8;
    const turnId = await session.startTurn();
    await session.step(turnId);
    session.percent = 70;
    await session.step(turnId);
    await session.endTurn(turnId);
    expect(session.prompts).toHaveLength(1);
    expect(session.lines).toEqual([]);
  });

  tab('기준 아래 · 서브에이전트 · 잘못된 경로 · 없는 문서 · 확장 없음이면 거절하고 넘기지 않는다', async session => {
    await session.open();
    const turnId = await session.startTurn();
    session.percent = 49;
    expect((await session.handoff()).deny).toContain('인계 기준 아래');
    session.percent = undefined;
    expect((await session.handoff()).deny).toContain('인계 기준 아래');
    session.percent = 60;
    expect((await session.handoff(DOC, 'agent-1')).deny).toContain('서브에이전트');
    for (const doc of ['plan/handoff.md', '~/handoff.md', '/work/handoff.txt', `${DOC}\n/x.md`, '/work/`x`.md', 7, null]) {
      session.files.set(String(doc), '');
      expect((await session.handoff(doc)).deny, String(doc)).toContain('.md 절대경로');
    }
    expect((await session.handoff('/work/none.md')).deny).toContain('인계 문서가 없습니다');
    session.files.delete(`${ROOT}/state.json`);
    expect((await session.handoff()).deny).toContain('확장의 상태를 읽지 못해');
    await session.endTurn(turnId);
    expect(session.commands).toEqual([]);
  });

  tab('도구의 권한은 기본 확인만 허용으로 바꾸고, 거부와 사용자가 정한 확인은 그대로 둔다', async session => {
    await session.open();
    const check = async (verdict: Json): Promise<unknown> => {
      session.verdict = verdict;
      return (await session.$.tool.check({ tool: TOOL, input: { doc: DOC } })).decision;
    };
    expect(await check({ decision: 'ask' })).toBe('allow');
    expect(await check({ decision: 'deny', reason: '막음' })).toBe('deny');
    expect(await check({ decision: 'ask', rule: 'mcp__cc-relay__handoff' })).toBe('ask');
    expect(await check({ decision: 'ask', hook: 'PreToolUse' })).toBe('ask');
  });
});
