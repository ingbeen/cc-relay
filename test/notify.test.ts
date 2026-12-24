import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { test } from 'node:test';
import type { EngineState } from '../src/engine/engineState';
import { alerter, type Concern, concernsOf, plain, timeText } from '../src/ui/notify';
import { Bench, type BenchOptions, DAY, HOUR, type Limits, MINUTE } from '../support/bench';

const full = (bench: Bench, ms = HOUR): Limits => ({ fiveHour: [99, bench.now + ms] });

async function setUp(owners: readonly string[] = ['max', 'pro'], options: BenchOptions = {}): Promise<{ bench: Bench; told: Concern[] }> {
  const told: Concern[] = [];
  const announcer = alerter(concern => told.push(concern), () => bench.now);
  const bench: Bench = await Bench.open(owners, { ...options, announcer });
  bench.server.limits.set('max', full(bench)).set('pro', { fiveHour: [10] });
  await bench.tick();
  return { bench, told };
}

async function concernsWith(bench: Bench, change: Partial<EngineState>): Promise<Concern[]> {
  const { state, book } = await bench.engine.look();
  return concernsOf({ state: { ...state, ...change }, book }, bench.now);
}

test('문제가 없으면 알릴 것도 칸을 물들일 것도 없다', async () => {
  const { bench, told } = await setUp();
  assert.deepEqual([await concernsWith(bench, {}), told], [[], []]);
});

test('V17 교체에는 알림이 없다 — 자동 교체와 메뉴로 한 교체 모두', async () => {
  const { bench, told } = await setUp();
  bench.tab('one').measure(full(bench));
  await bench.tick();
  bench.server.limits.set('max', { fiveHour: [10] });
  await bench.pass(2 * MINUTE);
  bench.write('requests/menu.json', { reason: 'swap', to: 'uuid-max', askedAt: bench.now });
  await bench.tick();
  assert.deepEqual([bench.swaps.length, bench.liveOwner, told], [2, 'max', []]);
});

test('V17 교체가 연속 3번 실패하면 «자동 교체 멈춤»을 한 번 알리고, 다시 점검으로 풀게 한다', async () => {
  const { bench, told } = await setUp(['max', 'pro'], { replacer: { replace: async () => Promise.reject(new Error('FAKE')) } });
  for (let round = 0; round < 5; round += 1) {
    bench.tab('one').measure(full(bench));
    await bench.pass(2 * MINUTE);
  }
  assert.deepEqual(told.map(({ key, title, tone, remedy }) => [key, title, tone, remedy.kind]), [['stop:failures', '자동 교체 멈춤', 'yellow', 'recheck']]);
  assert.match(told[0]?.detail ?? '', /연속 3번.*다시 점검/);
  assert.equal(JSON.stringify(told).includes('FAKE'), false);
});

test('V24 되돌리기까지 실패했거나 로그인이 섞였으면 /login 하고 다시 점검하라고 알린다', async () => {
  const { bench } = await setUp();
  for (const kind of ['notRestored', 'mixed'] as const) {
    const stop = { kind, reason: '로그인이 섞였을 수 있습니다 — `/login` 으로 다시 로그인하세요', at: 1 };
    const [concern, ...others] = await concernsWith(bench, { stop });
    assert.deepEqual([concern?.isAlert, concern?.tone, concern?.remedy.kind, others], [true, 'yellow', 'recheck', []]);
    assert.match(concern?.detail ?? '', /\/login.*다시 점검/);
  }
});

test('V24 키체인과 설정 파일의 계정이 섞이면 실제로 한 번 알린다', async () => {
  const { bench, told } = await setUp();
  bench.setLiveLogin('low');
  for (let round = 0; round < 3; round += 1) {
    bench.tab('one').measure(full(bench));
    await bench.pass(2 * MINUTE);
  }
  assert.deepEqual(told.map(({ key }) => key), ['stop:mixed']);
});

test('지금 계정이 등록돼 있지 않아 멈췄으면 계정 추가로 이끈다', async () => {
  const { bench, told } = await setUp();
  await bench.engine.registry.remove('uuid-max');
  bench.tab('one').measure(full(bench));
  await bench.pass(2 * MINUTE);
  assert.deepEqual(told.map(({ key, remedy }) => [key, remedy.kind]), [['stop:unregistered', 'add']]);
  assert.deepEqual((await concernsWith(bench, {})).map(({ key }) => key), ['stop:unregistered']);
});

test('지금 계정이 등록되기 전에는 메뉴에서만 등록을 권한다 — 칸을 물들이거나 알리지 않는다', async () => {
  const { bench, told } = await setUp();
  await bench.engine.registry.remove('uuid-max');
  await bench.tick();
  const concerns = await concernsWith(bench, {});
  assert.deepEqual(concerns.map(({ key, tone, isAlert, remedy }) => [key, tone, isAlert, remedy.kind]), [['unlisted', 'plain', false, 'add']]);
  assert.deepEqual(told, []);
});

test('V22 형식 점검이 실패하면 칸은 노랑이고 한 번 알리며, 이어 가는 것도 알려 준다', async () => {
  const { bench, told } = await setUp();
  writeFileSync(bench.binary.file, '잠금 이름 없음');
  bench.binary.version = '9.9.10';
  await bench.pass(5 * MINUTE);
  assert.deepEqual(told.map(({ key, tone, remedy }) => [key, tone, remedy.kind]), [['check', 'yellow', 'recheck']]);
  assert.match(told[0]?.detail ?? '', /잠금 이름.*\/login.*다시 점검.*사용량 표시와 맥락 이어가기는 계속/);
});

test('V22 «점검 전»은 칸만 노랑이고 알리지 않는다', async () => {
  const { bench } = await setUp();
  for (const check of [{ kind: 'pending' }, { kind: 'unavailable', reason: '키체인을 읽지 못했습니다' }] as const) {
    const concerns = await concernsWith(bench, { check });
    assert.deepEqual(concerns.map(({ title, tone, isAlert }) => [title, tone, isAlert]), [['점검 전', 'yellow', false]]);
  }
});

test('V13 바꿀 계정이 없으면 가장 이른 리셋과 함께 한 번 알리고 칸은 빨강이다', async () => {
  const { bench, told } = await setUp();
  await bench.engine.registry.change('uuid-pro', { isPaused: true });
  const reset = bench.now + 2 * HOUR;
  for (let round = 0; round < 3; round += 1) {
    bench.tab('one').measure({ fiveHour: [99, reset] });
    await bench.pass(2 * MINUTE);
  }
  assert.deepEqual(told.map(({ key, title, tone, detail }) => [key, title, tone, detail]), [
    ['shortage', '바꿀 계정 없음', 'red', `가장 이른 리셋 ${timeText(reset, bench.now)}`],
  ]);
  assert.equal(bench.liveOwner, 'max');
});

test('V13 멈춘 탭이 리셋되면 이어질 때만 그렇다고 덧붙인다 — 5시간을 넘으면 알림만 한다', async () => {
  for (const [ms, willResume] of [[2 * HOUR, true], [2 * DAY, false]] as const) {
    const { bench, told } = await setUp();
    const limits: Limits = { sevenDay: [100, bench.now + ms] };
    bench.server.limits.set('max', limits).set('pro', limits);
    await bench.pass(2 * MINUTE);
    bench.tab('one').hitLimit(limits);
    await bench.tick();
    assert.deepEqual([told.map(({ key }) => key), told[0]?.detail.includes('이어서 진행합니다')], [['shortage'], willResume]);
  }
});

test('리셋 시각을 모르면 모른다고 적고, 특정 모델의 한도일 수 있다고 알린다', async () => {
  const { bench } = await setUp();
  const [concern] = await concernsWith(bench, { shortage: { willResume: false } });
  assert.match(concern?.detail ?? '', /모릅니다.*다른 모델로 바꿔/);
});

test('V17 재로그인이 필요해진 계정마다 한 번 알리고, 보류한 계정과 지금 쓰는 계정은 알리지 않는다', async () => {
  const { bench, told } = await setUp(['max', 'pro', 'low', 'off']);
  await bench.engine.registry.change('uuid-off', { needsLogin: true, isPaused: true });
  await bench.engine.registry.change('uuid-max', { needsLogin: true });
  await bench.engine.registry.change('uuid-pro', { needsLogin: true, alias: '회의용' });
  await bench.pass(3 * MINUTE);
  assert.deepEqual(told.map(({ title, tone, remedy }) => [title, tone, remedy]), [['재로그인 필요 — 회의용', 'yellow', { kind: 'login', uuid: 'uuid-pro' }]]);
});

test('V17 앞의 일을 이미 알렸으면 뒤에 생긴 일만 알린다', async () => {
  const { bench, told } = await setUp(['max', 'pro', 'low']);
  await bench.engine.registry.change('uuid-pro', { needsLogin: true });
  await bench.tick();
  await bench.engine.registry.change('uuid-low', { needsLogin: true });
  await bench.tick();
  assert.deepEqual(told.map(({ key }) => key), ['login:uuid-pro', 'login:uuid-low']);
});

test('V15 쉬는 계정이 모두 오래 조회 실패면 칸은 노랑이고 알림은 없다', async () => {
  const { bench, told } = await setUp();
  bench.server.limits.set('pro', 503);
  await bench.pass(HOUR);
  const concerns = await concernsWith(bench, {});
  assert.deepEqual(concerns.map(({ key, tone, isAlert }) => [key, tone, isAlert]), [['readings', 'yellow', false]]);
  assert.deepEqual(told, []);
});

test('엔진이 차례를 마치지 못한 까닭은 칸과 메뉴로만 알린다', async () => {
  const { bench } = await setUp();
  const concerns = await concernsWith(bench, { trouble: '상태 파일에 쓰지 못했습니다' });
  assert.deepEqual(concerns.map(({ tone, isAlert, detail }) => [tone, isAlert, detail]), [['yellow', false, '상태 파일에 쓰지 못했습니다. 잠시 뒤 다시 합니다']]);
});

test('시각은 오늘이면 시 · 분만, 아니면 날짜를 붙이고, 초는 반올림한다', () => {
  const now = new Date(2026, 11, 22, 21, 0).getTime();
  assert.equal(timeText(new Date(2026, 11, 22, 22, 49, 59, 900).getTime(), now), '22:50');
  assert.equal(timeText(new Date(2026, 11, 26, 9, 5).getTime(), now), '12-26 09:05');
});

test('알림 글에는 백틱을 빼고 보인다', () => {
  assert.equal(plain('손으로 `/login` 하세요'), '손으로 /login 하세요');
});

test('지금 계정을 확인하지 못해 자동 교체가 거절되는 동안 칸은 노랑이고 까닭을 보이며, 교체되면 없어진다', async () => {
  const { bench, told } = await setUp();
  bench.server.expired.add('FAKE-ACCESS-max');
  bench.tab('one').measure(full(bench));
  await bench.pass(10 * MINUTE);
  const [concern, ...others] = await concernsWith(bench, {});
  assert.deepEqual([concern?.key, concern?.tone, concern?.isAlert, others, bench.liveOwner], ['refusal', 'yellow', false, [], 'max']);
  assert.match(concern?.detail ?? '', /지금 계정을 확인하지 못했습니다.*401.*1분마다/);
  bench.server.expired.clear();
  await bench.pass(2 * MINUTE);
  assert.deepEqual([bench.liveOwner, await concernsWith(bench, {}), told], ['pro', [], []]);
});
