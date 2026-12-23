import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { EngineState, Snapshot } from '../src/engine/engineState';
import { barView } from '../src/ui/statusBar';
import { Bench, HOUR, MINUTE } from '../support/bench';

async function setUp(): Promise<{ bench: Bench; snapshot: Snapshot }> {
  const bench = await Bench.open(['max', 'pro']);
  bench.server.limits.set('pro', { fiveHour: [10] });
  await bench.tick();
  bench.tab('one').measure({ fiveHour: [42.9, bench.now + HOUR], sevenDay: [18, bench.now + 50 * HOUR] });
  await bench.tick();
  return { bench, snapshot: await bench.engine.look() };
}

const withState = ({ state, book }: Snapshot, change: Partial<EngineState>): Snapshot => ({ state: { ...state, ...change }, book });

test('V14 칸은 지금 계정의 이름과 5시간 · 주간 사용량이다 — 닿지 않은 % 로 올려 적지 않는다', async () => {
  const { bench, snapshot } = await setUp();
  assert.deepEqual(barView(snapshot, bench.now), { text: 'max 42% · 18%', tone: 'plain' });
  await bench.engine.registry.change('uuid-max', { alias: '개인' });
  await bench.tick();
  assert.equal(barView(await bench.engine.look(), bench.now).text, '개인 42% · 18%');
});

test('모르는 값과, 읽은 뒤 리셋된 창의 값은 – 로 둔다', async () => {
  const { bench, snapshot } = await setUp();
  assert.equal(barView(snapshot, bench.now + 2 * HOUR).text, 'max – · 18%');
  assert.equal(barView(withState(snapshot, { readings: {} }), bench.now).text, 'max – · –');
});

test('V22 점검을 마치기 전이면 끝에 «점검 전»이 붙고 노랑이다', async () => {
  const { bench, snapshot } = await setUp();
  for (const check of [{ kind: 'pending' }, { kind: 'unavailable', reason: '' }] as const) {
    assert.deepEqual(barView(withState(snapshot, { check }), bench.now), { text: 'max 42% · 18% · 점검 전', tone: 'yellow' });
  }
});

test('손볼 것이 있으면 노랑, 바꿀 계정이 없으면 다른 까닭이 있어도 빨강이다', async () => {
  const { bench, snapshot } = await setUp();
  const stop = { kind: 'failures', reason: '', at: 1 } as const;
  const shortage = { willResume: false };
  const toneOf = (change: Partial<EngineState>): string => barView(withState(snapshot, change), bench.now).tone;
  assert.deepEqual([{ stop }, { check: { kind: 'failed', reason: '' } as const }, { areIdleReadingsFailing: true }, { trouble: '까닭' }].map(toneOf), ['yellow', 'yellow', 'yellow', 'yellow']);
  assert.deepEqual([{ shortage }, { shortage, trouble: '까닭' }].map(toneOf), ['red', 'red']);
});

test('V15 쉬는 계정의 조회가 30분 넘게 실패하면 칸이 노랑이 됐다가, 되면 돌아온다', async () => {
  const { bench } = await setUp();
  bench.server.limits.set('pro', 503);
  await bench.pass(20 * MINUTE);
  assert.equal(barView(await bench.engine.look(), bench.now).tone, 'plain');
  await bench.pass(30 * MINUTE);
  assert.equal(barView(await bench.engine.look(), bench.now).tone, 'yellow');
  bench.server.limits.set('pro', { fiveHour: [10] });
  await bench.pass(11 * MINUTE);
  assert.equal(barView(await bench.engine.look(), bench.now).tone, 'plain');
});

test('아직 지금 계정을 모르면 이름만, 상태를 읽지 못하면 노랑으로 보인다', async () => {
  const { bench, snapshot } = await setUp();
  assert.equal(barView(withState(snapshot, { current: undefined }), bench.now).text, 'cc-relay');
  assert.deepEqual(barView(undefined, bench.now), { text: 'cc-relay', tone: 'yellow' });
});
