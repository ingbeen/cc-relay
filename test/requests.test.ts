import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Bench, DAY, HOUR, type Limits, MINUTE } from '../support/bench';

const free: Limits = { fiveHour: [10, undefined], sevenDay: [20, undefined] };

const fiveHourFull = (bench: Bench, ms: number, sevenDay = 40): Limits => ({
  fiveHour: [100, bench.now + ms],
  sevenDay: [sevenDay, bench.now + 3 * DAY],
});

const afterReset = (bench: Bench, sevenDay = 40): Limits => ({
  fiveHour: [2, bench.now + 5 * HOUR],
  sevenDay: [sevenDay, bench.now + 2 * DAY],
});

async function stoppedTab(limits: { max: (bench: Bench) => Limits; pro: (bench: Bench) => Limits }): Promise<{ bench: Bench; tab: ReturnType<Bench['tab']> }> {
  const bench = await Bench.open(['max', 'pro']);
  bench.server.limits.set('max', limits.max(bench)).set('pro', limits.pro(bench));
  await bench.tick();
  const tab = bench.tab('one');
  tab.hitLimit(limits.max(bench));
  await bench.tick();
  return { bench, tab };
}

test('V12 바꿀 계정이 있으면 교체하고, 반영 시간이 지난 뒤 그 탭에만 «계속»이 한 번 간다', async () => {
  const bench = await Bench.open(['max', 'pro']);
  bench.server.limits.set('max', fiveHourFull(bench, HOUR)).set('pro', free);
  await bench.tick();
  const [stopped, other] = [bench.tab('one'), bench.tab('two')];
  other.measure({ fiveHour: [99, bench.now + HOUR] });
  stopped.hitLimit(fiveHourFull(bench, HOUR));
  await bench.tick();
  assert.deepEqual([bench.liveOwner, bench.swaps.length, stopped.sent], ['pro', 1, 0]);
  assert.deepEqual([bench.swaps[0]?.['reason'], bench.swaps[0]?.['percent']], ['limit', 100]);
  await bench.tick();
  await bench.tick();
  assert.equal(stopped.sent, 0);
  await bench.tick(5_400);
  await bench.pass(10 * MINUTE);
  assert.deepEqual([stopped.sent, other.sent, stopped.hasRequest, other.hasRequest, bench.swaps.length], [1, 0, false, false, 1]);
});

test('V12 교체 앞에 시작한 요청의 한도 오류가 교체 뒤에 도착하면, 다시 교체하지 않고 «계속»만 한 번 간다', async () => {
  const bench = await Bench.open(['max', 'pro']);
  bench.server.limits.set('max', fiveHourFull(bench, HOUR)).set('pro', free);
  await bench.tick();
  const startedAt = bench.now;
  bench.tab('one').measure({ fiveHour: [96, bench.now + HOUR] });
  await bench.tick();
  assert.equal(bench.liveOwner, 'pro');
  const late = bench.tab('late');
  late.hitLimit(fiveHourFull(bench, HOUR), startedAt);
  await bench.pass(5 * MINUTE);
  assert.deepEqual([late.sent, bench.swaps.length, bench.liveOwner], [1, 1, 'pro']);
});

test('V33 ① 지금 계정이 먼저 풀리면 교체 없이 «계속»이 한 번 가고, 그 뒤로 지금 계정을 조회하지 않는다', async () => {
  const { bench, tab } = await stoppedTab({ max: b => fiveHourFull(b, 2 * HOUR), pro: b => fiveHourFull(b, 4 * HOUR) });
  await bench.pass(2 * HOUR - MINUTE);
  assert.deepEqual([tab.sent, tab.isWaiting], [0, true]);
  await bench.pass(MINUTE);
  bench.server.limits.set('max', afterReset(bench));
  await bench.pass(3 * MINUTE);
  assert.deepEqual([tab.sent, bench.swaps.length, bench.liveOwner, tab.hasRequest], [1, 0, 'max', false]);
  const asked = bench.server.count('usage', 'max');
  await bench.pass(30 * MINUTE);
  assert.deepEqual([tab.sent, bench.server.count('usage', 'max')], [1, asked]);
  assert.deepEqual([bench.state().waits, bench.state().shortage], [{}, undefined]);
});

test('V33 ① 탭이 들고 온 리셋이 서버보다 늦어도, 이어 간 뒤에는 그 요청으로 교체하지 않는다', async () => {
  const bench = await Bench.open(['max', 'pro']);
  bench.server.limits.set('max', fiveHourFull(bench, HOUR)).set('pro', fiveHourFull(bench, 3 * HOUR));
  await bench.tick();
  const tab = bench.tab('one');
  tab.hitLimit(fiveHourFull(bench, 5 * HOUR));
  await bench.pass(HOUR);
  bench.server.limits.set('max', afterReset(bench));
  await bench.pass(3 * MINUTE);
  bench.server.limits.set('pro', free);
  await bench.pass(15 * MINUTE);
  assert.deepEqual([tab.sent, bench.swaps.length, tab.hasRequest], [1, 0, false]);
});

test('V33 ② 다른 계정이 먼저 풀리면 교체하고 «계속»이 한 번 가며, 뒤이은 교체에는 가지 않는다', async () => {
  const { bench, tab } = await stoppedTab({ max: b => fiveHourFull(b, 4 * HOUR), pro: b => fiveHourFull(b, HOUR) });
  await bench.pass(HOUR);
  bench.server.limits.set('pro', afterReset(bench));
  await bench.pass(3 * MINUTE);
  assert.deepEqual([tab.sent, bench.swaps.length, bench.liveOwner], [1, 1, 'pro']);
  bench.server.limits.set('max', free);
  bench.tab('two').measure({ fiveHour: [97, bench.now + HOUR] });
  await bench.pass(5 * MINUTE);
  assert.deepEqual([tab.sent, bench.swaps.length, bench.liveOwner], [1, 2, 'max']);
});

test('V33 ③ 가장 이른 리셋이 5시간을 넘으면 «계속» 없이 끝내고, 지금 계정 조회도 멈춘다', async () => {
  const weekly = (bench: Bench): Limits => ({ fiveHour: [10, bench.now + HOUR], sevenDay: [100, bench.now + 2 * DAY] });
  const { bench, tab } = await stoppedTab({ max: weekly, pro: weekly });
  assert.deepEqual([tab.sent, tab.isWaiting], [0, false]);
  assert.deepEqual(bench.state().shortage, { earliestReset: bench.now - 10_000 + 2 * DAY, willResume: false });
  const asked = bench.server.count('usage', 'max');
  await bench.pass(HOUR, 5 * MINUTE);
  assert.deepEqual([tab.sent, bench.server.count('usage', 'max')], [0, asked]);
});

test('V33 ③ 뒤에 다른 계정이 풀리면 교체는 하되 «계속»은 보내지 않는다', async () => {
  const weekly = (bench: Bench): Limits => ({ sevenDay: [100, bench.now + 2 * DAY] });
  const { bench, tab } = await stoppedTab({ max: weekly, pro: weekly });
  bench.server.limits.set('pro', free);
  await bench.pass(12 * MINUTE);
  assert.deepEqual([tab.sent, bench.swaps.length, bench.liveOwner, tab.hasRequest], [0, 1, 'pro', false]);
});

test('V33 ③ 모델별 한도로 그만둔 탭도 교체 요청으로는 남아, 다른 계정이 풀리면 «계속» 없이 교체한다', async () => {
  const model = (bench: Bench): Limits => ({ fiveHour: [30, bench.now + HOUR], sevenDay: [40, bench.now + 3 * DAY] });
  const { bench, tab } = await stoppedTab({ max: model, pro: b => ({ sevenDay: [100, b.now + 2 * DAY] }) });
  await bench.pass(5 * MINUTE);
  assert.deepEqual([tab.isWaiting, tab.hasRequest, bench.state().shortage?.willResume], [false, true, false]);
  bench.server.limits.set('pro', free);
  await bench.pass(12 * MINUTE);
  assert.deepEqual([tab.sent, bench.swaps.length, bench.liveOwner], [0, 1, 'pro']);
});

for (const failure of ['토큰 만료', '서버 오류'] as const) {
  test(`V33 ③ 지금 계정의 조회가 실패하는 동안에도(${failure}), 막은 창과 다른 계정의 리셋이 모두 5시간을 넘게 되면 끝내고 며칠 뒤에도 보내지 않는다`, async () => {
    const weekly = (bench: Bench): Limits => ({ fiveHour: [10, bench.now + HOUR], sevenDay: [100, bench.now + 2 * DAY] });
    const { bench, tab } = await stoppedTab({ max: weekly, pro: b => fiveHourFull(b, HOUR) });
    if (failure === '토큰 만료') bench.server.expired.add('FAKE-ACCESS-max');
    else bench.server.limits.set('max', 503);
    await bench.pass(HOUR - 5 * MINUTE, 5 * MINUTE);
    assert.equal(tab.isWaiting, true);
    bench.server.limits.set('pro', weekly(bench));
    await bench.pass(10 * MINUTE);
    assert.deepEqual([tab.sent, tab.isWaiting, bench.state().shortage?.willResume], [0, false, false]);
    await bench.pass(3 * DAY, 2 * HOUR);
    assert.deepEqual([tab.sent, bench.swaps.length], [0, 0]);
  });
}

async function refusedTab(carried: (bench: Bench) => Limits, pro: (bench: Bench) => Limits): Promise<{ bench: Bench; tab: ReturnType<Bench['tab']> }> {
  const bench = await Bench.open(['max', 'pro']);
  bench.server.limits.set('pro', pro(bench));
  bench.server.expired.add('FAKE-ACCESS-max');
  await bench.tick();
  const tab = bench.tab('one');
  tab.hitLimit(carried(bench));
  await bench.tick();
  return { bench, tab };
}

const weeklyOnly = (bench: Bench): Limits => ({ sevenDay: [97, bench.now + 2 * DAY] });

test('V33 ⑭ 한 번도 조회하지 못했어도 탭과 다른 계정이 아는 리셋이 모두 5시간을 넘으면 끝내고, 며칠 뒤에도 보내지 않는다', async () => {
  const { bench, tab } = await refusedTab(weeklyOnly, weeklyOnly);
  assert.deepEqual([tab.sent, tab.isWaiting, bench.state().shortage?.willResume], [0, false, false]);
  await bench.pass(3 * DAY, 2 * HOUR);
  assert.deepEqual([tab.sent, bench.swaps.length], [0, 0]);
});

test('V33 ⑭ 한 번도 조회하지 못했어도 5시간 안에 풀릴 계정이 있으면 기다린다', async () => {
  const other = await refusedTab(weeklyOnly, b => fiveHourFull(b, 2 * HOUR));
  assert.deepEqual([other.tab.sent, other.tab.isWaiting], [0, true]);
  const own = await refusedTab(b => ({ fiveHour: [40, b.now + 3 * HOUR], sevenDay: [97, b.now + 2 * DAY] }), weeklyOnly);
  await own.bench.pass(3 * HOUR - MINUTE, 10 * MINUTE);
  assert.deepEqual([own.tab.sent, own.tab.isWaiting], [0, true]);
  await own.bench.pass(3 * MINUTE);
  assert.equal(own.tab.sent, 1);
});

test('V33 ⑭ 한 번도 조회하지 못했어도 탭이 주간 100% 인 것을 알면, 5시간 창이 곧 리셋돼도 곧바로 끝내고 며칠 뒤에도 보내지 않는다', async () => {
  const { bench, tab } = await refusedTab(b => ({ fiveHour: [40, b.now + 3 * HOUR], sevenDay: [100, b.now + 2 * DAY] }), weeklyOnly);
  assert.deepEqual([tab.sent, tab.isWaiting], [0, false]);
  await bench.pass(3 * DAY, 2 * HOUR);
  assert.deepEqual([tab.sent, bench.swaps.length], [0, 0]);
});

test('V33 ⑭ 한 번도 조회하지 못했고 5시간 100% 의 리셋 시각을 모르면, 멈춘 때부터 5시간을 기다려 한 번 보낸다', async () => {
  const { bench, tab } = await refusedTab(b => ({ fiveHour: [100, undefined], sevenDay: [40, b.now + 2 * DAY] }), weeklyOnly);
  await bench.pass(5 * HOUR - MINUTE, 10 * MINUTE);
  assert.deepEqual([tab.sent, tab.isWaiting], [0, true]);
  await bench.pass(3 * MINUTE);
  assert.equal(tab.sent, 1);
});

test('지금 계정을 조회하지 못한 채 교체해도, 기록에는 먼저 풀리는 창이 아니라 한도에 가까운 창의 % 를 남긴다', async () => {
  const bench = await Bench.open(['max', 'pro']);
  bench.server.limits.set('max', 429).set('pro', free);
  await bench.tick();
  bench.tab('one').hitLimit({ fiveHour: [30, bench.now + HOUR], sevenDay: [99, bench.now + 2 * DAY] });
  await bench.tick();
  assert.deepEqual([bench.liveOwner, bench.swaps[0]?.['percent']], ['pro', 99]);
});

test('막은 창을 모른 채 그만둔 요청도 이레가 지나면 버린다', async () => {
  const bench = await Bench.open(['max', 'pro']);
  await bench.engine.registry.change('uuid-pro', { isPaused: true });
  await bench.tick();
  const tab = bench.tab('one');
  tab.hitLimit();
  await bench.tick();
  await bench.tick(7 * DAY - 10_000);
  assert.equal(tab.hasRequest, true);
  await bench.tick(10_000);
  assert.deepEqual([tab.hasRequest, bench.state().shortage], [false, undefined]);
});

test('V33 ④ 기다리는 동안 사람이 입력하면 «계속»이 가지 않고 지금 계정 조회도 멈춘다', async () => {
  const { bench, tab } = await stoppedTab({ max: b => fiveHourFull(b, HOUR), pro: b => fiveHourFull(b, 4 * HOUR) });
  await tab.typeByHand();
  const asked = bench.server.count('usage', 'max');
  await bench.pass(HOUR);
  bench.server.limits.set('max', afterReset(bench));
  await bench.pass(5 * MINUTE);
  assert.deepEqual([tab.sent, bench.server.count('usage', 'max'), bench.state().waits], [0, asked, {}]);
});

test('V33 ⑤ 지금 계정이 임계 아래인데 한도에 걸렸으면(모델별 한도) 지금 계정으로는 이어 가지 않고, 다른 계정이 풀리면 교체해 이어 간다', async () => {
  const model = (bench: Bench): Limits => ({ fiveHour: [30, bench.now + HOUR], sevenDay: [40, bench.now + 3 * DAY] });
  const { bench, tab } = await stoppedTab({ max: model, pro: b => fiveHourFull(b, 2 * HOUR) });
  await bench.pass(HOUR);
  bench.server.limits.set('max', afterReset(bench));
  await bench.pass(30 * MINUTE);
  assert.deepEqual([tab.sent, tab.isWaiting, bench.swaps.length], [0, true, 0]);
  await bench.pass(30 * MINUTE);
  bench.server.limits.set('pro', afterReset(bench));
  await bench.pass(3 * MINUTE);
  assert.deepEqual([tab.sent, bench.swaps.length, bench.liveOwner], [1, 1, 'pro']);
});

test('V33 ⑥ 막은 5시간은 풀렸고 주간은 임계 이상 100% 미만이면, 바꿀 계정이 없을 때 지금 계정으로 이어 간다', async () => {
  const { bench, tab } = await stoppedTab({ max: b => fiveHourFull(b, 2 * HOUR, 96), pro: b => ({ sevenDay: [100, b.now + 3 * DAY] }) });
  const { earliestReset, willResume } = bench.state().shortage ?? {};
  assert.deepEqual([(earliestReset ?? 0) - bench.now < 2 * HOUR, willResume], [true, true]);
  await bench.pass(2 * HOUR);
  bench.server.limits.set('max', afterReset(bench, 96));
  await bench.pass(3 * MINUTE);
  assert.deepEqual([tab.sent, bench.swaps.length], [1, 0]);
});

test('V33 ⑦ 다른 계정의 조회가 실패하면 60초마다 다시 보고, 그동안 그만두지 않는다', async () => {
  const bench = await Bench.open(['max', 'pro']);
  bench.server.limits.set('max', { sevenDay: [100, bench.now + 2 * DAY] }).set('pro', 503);
  await bench.tick();
  const tab = bench.tab('one');
  tab.hitLimit();
  await bench.tick();
  const asked = bench.server.count('usage', 'pro');
  await bench.pass(5 * MINUTE, 5_000);
  assert.deepEqual([bench.server.count('usage', 'pro') - asked, tab.isWaiting], [5, true]);
  bench.server.limits.set('pro', free);
  await bench.pass(2 * MINUTE, 5_000);
  assert.deepEqual([tab.sent, bench.liveOwner], [1, 'pro']);
});

test('V33 ⑦ 지금 계정 조회가 처음부터 오래 실패해도 그만두지 않고, 되면 그때 정해 이어 간다', async () => {
  const bench = await Bench.open(['max', 'pro']);
  const weekly: Limits = { sevenDay: [100, bench.now + 2 * DAY] };
  bench.server.limits.set('max', 'offline').set('pro', weekly);
  await bench.tick();
  const tab = bench.tab('one');
  tab.hitLimit();
  await bench.pass(40 * MINUTE);
  assert.deepEqual([tab.sent, tab.isWaiting], [0, true]);
  bench.server.limits.set('max', fiveHourFull(bench, HOUR));
  await bench.pass(HOUR);
  bench.server.limits.set('max', afterReset(bench));
  await bench.pass(3 * MINUTE);
  assert.deepEqual([tab.sent, bench.swaps.length], [1, 0]);
});

test('V33 ⑦ 막은 창의 리셋이 지났어도 서버에 닿지 않으면 보내지 않고, 닿으면 보낸다', async () => {
  const { bench, tab } = await stoppedTab({ max: b => fiveHourFull(b, HOUR), pro: b => ({ sevenDay: [100, b.now + 2 * DAY] }) });
  bench.server.limits.set('max', 'offline');
  await bench.pass(2 * HOUR);
  assert.deepEqual([tab.sent, tab.isWaiting], [0, true]);
  bench.server.limits.set('max', afterReset(bench));
  await bench.pass(3 * MINUTE);
  assert.equal(tab.sent, 1);
});

test('V33 ⑧ 기다리는 동안 토큰이 만료되면 막은 창의 리셋이 지난 때 이어 가고, 토큰은 갱신하지 않는다', async () => {
  const { bench, tab } = await stoppedTab({ max: b => fiveHourFull(b, 2 * HOUR), pro: b => fiveHourFull(b, 4 * HOUR) });
  bench.server.expired.add('FAKE-ACCESS-max');
  await bench.pass(2 * HOUR - 5 * MINUTE);
  assert.deepEqual([tab.sent, tab.isWaiting], [0, true]);
  await bench.pass(7 * MINUTE);
  assert.deepEqual([tab.sent, bench.swaps.length, bench.server.count('refresh')], [1, 0, 0]);
});

test('V33 ⑧ 리셋된 창이 다른 데서 다시 찼으면, 토큰이 만료돼도 새 리셋까지 기다린다', async () => {
  const { bench, tab } = await stoppedTab({ max: b => fiveHourFull(b, HOUR), pro: b => ({ sevenDay: [100, b.now + 2 * DAY] }) });
  await bench.pass(HOUR);
  bench.server.limits.set('max', fiveHourFull(bench, 2 * HOUR));
  await bench.pass(5 * MINUTE);
  bench.server.expired.add('FAKE-ACCESS-max');
  await bench.pass(HOUR);
  assert.deepEqual([tab.sent, tab.isWaiting], [0, true]);
  await bench.pass(HOUR);
  assert.equal(tab.sent, 1);
});

test('V33 ⑧ 토큰이 만료된 뒤 다른 계정이 풀리면, 기다리기 시작할 때 확인해 둔 계정으로 교체한다', async () => {
  const { bench, tab } = await stoppedTab({ max: b => fiveHourFull(b, 4 * HOUR), pro: b => fiveHourFull(b, HOUR) });
  bench.server.expired.add('FAKE-ACCESS-max');
  await bench.pass(HOUR);
  bench.server.limits.set('pro', afterReset(bench));
  await bench.pass(3 * MINUTE);
  assert.deepEqual([tab.sent, bench.swaps.length, bench.liveOwner], [1, 1, 'pro']);
});

test('V33 ⑧ 확인해 둔 것 없이 토큰이 만료됐으면(대표 창이 바뀜) 교체하지 못하고 막은 창의 리셋을 기다린다', async () => {
  const { bench, tab } = await stoppedTab({ max: b => fiveHourFull(b, 2 * HOUR), pro: b => fiveHourFull(b, HOUR) });
  bench.server.expired.add('FAKE-ACCESS-max');
  await bench.changeLeader();
  await bench.pass(HOUR);
  bench.server.limits.set('pro', afterReset(bench));
  await bench.pass(30 * MINUTE);
  assert.deepEqual([tab.sent, tab.isWaiting, bench.swaps.length, bench.state().stop], [0, true, 0, undefined]);
  await bench.pass(32 * MINUTE);
  assert.deepEqual([tab.sent, bench.swaps.length], [1, 0]);
});

test('V33 ⑧ 한 번도 조회하지 못한 채 토큰이 만료돼도, 요청이 들고 온 리셋이 지났으면 이어 간다', async () => {
  const bench = await Bench.open(['max', 'pro']);
  bench.server.limits.set('pro', { sevenDay: [100, bench.now + 2 * DAY] });
  bench.server.expired.add('FAKE-ACCESS-max');
  await bench.tick();
  const tab = bench.tab('one');
  tab.hitLimit({ fiveHour: [94, bench.now + HOUR], sevenDay: [96, bench.now + 3 * DAY] });
  await bench.pass(HOUR - MINUTE);
  assert.deepEqual([tab.sent, tab.isWaiting], [0, true]);
  await bench.pass(3 * MINUTE);
  assert.deepEqual([tab.sent, bench.server.count('refresh', 'max')], [1, 0]);
});

test('V33 ⑨ 자동 교체가 멈춰 있으면 바꿀 계정이 있어도 교체하지 않고, 지금 계정이 풀리면 이어 간다', async () => {
  const bench = await Bench.open(['max', 'pro']);
  bench.write('state.json', { ...(bench.state()), format: 1, stop: { kind: 'failures', reason: '시험', at: 1 }, failures: 3, waits: {}, answers: {}, menuAnswers: {}, readings: {}, passedVersions: [] });
  bench.server.limits.set('max', fiveHourFull(bench, HOUR)).set('pro', free);
  const tab = bench.tab('one');
  tab.hitLimit(fiveHourFull(bench, HOUR));
  await bench.pass(HOUR);
  assert.deepEqual([tab.sent, tab.isWaiting, bench.swaps.length, bench.state().shortage], [0, true, 0, undefined]);
  bench.server.limits.set('max', afterReset(bench));
  await bench.pass(3 * MINUTE);
  assert.deepEqual([tab.sent, bench.swaps.length, bench.liveOwner], [1, 0, 'max']);
});

test('탭 둘이 같은 창에 막히면 풀릴 때 탭마다 한 번씩 간다', async () => {
  const { bench, tab } = await stoppedTab({ max: b => fiveHourFull(b, HOUR), pro: b => fiveHourFull(b, 4 * HOUR) });
  await bench.pass(10 * MINUTE);
  const second = bench.tab('two');
  second.hitLimit();
  await bench.pass(50 * MINUTE);
  bench.server.limits.set('max', afterReset(bench));
  await bench.pass(5 * MINUTE);
  assert.deepEqual([tab.sent, second.sent, bench.swaps.length], [1, 1, 0]);
});

test('탭 둘이 다른 까닭으로 멈추면 탭마다 따로 정한다 — 앞 탭은 모델별 한도, 뒤 탭은 5시간 한도', async () => {
  const model = (bench: Bench): Limits => ({ fiveHour: [90, bench.now + HOUR], sevenDay: [40, bench.now + 3 * DAY] });
  const { bench, tab: first } = await stoppedTab({ max: model, pro: b => fiveHourFull(b, 4 * HOUR) });
  await bench.tick(20_000);
  bench.server.limits.set('max', fiveHourFull(bench, HOUR));
  const second = bench.tab('two');
  second.hitLimit();
  await bench.pass(HOUR);
  bench.server.limits.set('max', afterReset(bench));
  await bench.pass(5 * MINUTE);
  assert.deepEqual([first.sent, first.isWaiting, second.sent, bench.swaps.length], [0, true, 1, 0]);
});

test('이어 간 «계속»이 다시 5시간 한도에 걸리면 새로 기다려 다시 한 번 간다', async () => {
  const { bench, tab } = await stoppedTab({ max: b => fiveHourFull(b, HOUR), pro: b => ({ sevenDay: [100, b.now + 2 * DAY] }) });
  await bench.pass(HOUR);
  bench.server.limits.set('max', afterReset(bench));
  await bench.pass(3 * MINUTE);
  assert.equal(tab.sent, 1);
  await bench.pass(HOUR);
  bench.server.limits.set('max', fiveHourFull(bench, 3 * HOUR));
  tab.hitLimit(fiveHourFull(bench, 3 * HOUR));
  await bench.pass(3 * HOUR - MINUTE);
  assert.equal(tab.sent, 1);
  await bench.pass(MINUTE);
  bench.server.limits.set('max', afterReset(bench));
  await bench.pass(3 * MINUTE);
  assert.equal(tab.sent, 2);
});

test('이어 간 «계속»이 모델별 한도에 걸리면 «계속»을 되풀이하지 않는다', async () => {
  const { bench, tab } = await stoppedTab({ max: b => fiveHourFull(b, HOUR), pro: b => fiveHourFull(b, 4 * HOUR) });
  const old = fiveHourFull(bench, HOUR - 5_000);
  await bench.pass(HOUR);
  bench.server.limits.set('max', afterReset(bench));
  await bench.pass(3 * MINUTE);
  assert.equal(tab.sent, 1);
  for (let round = 0; round < 5; round += 1) {
    if (!tab.isWaiting) tab.hitLimit(old);
    await bench.pass(5 * MINUTE);
  }
  assert.deepEqual([tab.sent, bench.swaps.length], [1, 0]);
});

const modelLimited: Limits = { fiveHour: [30, undefined], sevenDay: [40, undefined] };

test('두 계정이 모두 모델별 한도에 걸리면 한 번만 바꿔 보고 그만둔다 — 교체와 «계속»을 되풀이하지 않는다', async () => {
  const bench = await Bench.open(['max', 'pro']);
  bench.server.limits.set('max', modelLimited).set('pro', modelLimited);
  await bench.tick();
  const tab = bench.tab('one');
  tab.hitLimit(modelLimited);
  await bench.pass(2 * MINUTE);
  assert.deepEqual([tab.sent, bench.liveOwner], [1, 'pro']);
  tab.hitLimit(modelLimited);
  await bench.pass(2 * HOUR);
  assert.deepEqual([tab.sent, tab.isWaiting, bench.swaps.length, bench.liveOwner], [1, false, 1, 'pro']);
  assert.notEqual(bench.state().shortage, undefined);
  await bench.changeLeader();
  tab.hitLimit(modelLimited);
  await bench.pass(HOUR);
  assert.deepEqual([tab.sent, bench.swaps.length], [1, 1]);
  await bench.pass(DAY, 5 * MINUTE);
  assert.deepEqual([tab.sent, bench.swaps.length, bench.liveOwner], [1, 2, 'max']);
});

test('모델별 한도에 걸린 계정이 둘이고 셋째가 멀쩡하면 셋째까지 가서 이어진다', async () => {
  const bench = await Bench.open(['max', 'pro', 'low']);
  for (const owner of ['max', 'pro', 'low']) bench.server.limits.set(owner, modelLimited);
  await bench.tick();
  const tab = bench.tab('one');
  for (let round = 0; round < 10; round += 1) {
    if (!tab.isWaiting && bench.liveOwner !== 'low') tab.hitLimit(modelLimited);
    await bench.pass(5 * MINUTE);
  }
  assert.deepEqual([tab.sent, bench.swaps.length, bench.liveOwner], [2, 2, 'low']);
});

test('5시간 한도로 떠난 계정은 풀린 뒤 모델별 한도에 걸렸을 때 후보다', async () => {
  const bench = await Bench.open(['max', 'pro']);
  bench.server.limits.set('max', fiveHourFull(bench, HOUR)).set('pro', modelLimited);
  await bench.tick();
  const tab = bench.tab('one');
  tab.hitLimit(fiveHourFull(bench, HOUR));
  await bench.pass(HOUR);
  assert.deepEqual([tab.sent, bench.liveOwner], [1, 'pro']);
  bench.server.limits.set('max', afterReset(bench));
  await bench.pass(15 * MINUTE);
  tab.hitLimit(modelLimited);
  await bench.pass(5 * MINUTE);
  assert.deepEqual([tab.sent, bench.liveOwner, bench.swaps.length], [2, 'max', 2]);
});

test('모델별 한도로 떠난 계정도 임계 때문에 바꿀 때는 후보다', async () => {
  const bench = await Bench.open(['max', 'pro']);
  bench.server.limits.set('max', modelLimited).set('pro', modelLimited);
  await bench.tick();
  bench.tab('one').hitLimit(modelLimited);
  await bench.pass(2 * MINUTE);
  assert.equal(bench.liveOwner, 'pro');
  bench.tab('two').measure({ fiveHour: [96, bench.now + HOUR] });
  await bench.pass(2 * MINUTE);
  assert.deepEqual([bench.liveOwner, bench.swaps.length], ['max', 2]);
});

test('탭이 이미 지난 리셋을 들고 왔고 지금 계정도 조회되지 않으면, 풀린 것으로 보지 않고 기다린다 — «계속»을 되풀이하지 않는다', async () => {
  for (const block of ['조회 거절', '토큰 만료']) {
    const bench = await Bench.open(['max', 'pro']);
    bench.server.limits.set('pro', { sevenDay: [100, bench.now + 2 * DAY] });
    if (block === '조회 거절') bench.server.limits.set('max', 429);
    else bench.server.expired.add('FAKE-ACCESS-max');
    await bench.tick();
    const tab = bench.tab('one');
    const old: Limits = { fiveHour: [100, bench.now - HOUR], sevenDay: [40, bench.now - MINUTE] };
    for (let round = 0; round < 30; round += 1) {
      if (!tab.isWaiting) tab.hitLimit(old);
      await bench.pass(MINUTE);
    }
    assert.deepEqual([tab.sent, tab.isWaiting, bench.swaps.length], [0, true, 0], block);
    bench.server.expired.clear();
    bench.server.limits.set('max', fiveHourFull(bench, HOUR));
    await bench.pass(HOUR - MINUTE);
    assert.equal(tab.sent, 0, block);
    bench.server.limits.set('max', afterReset(bench));
    await bench.pass(3 * MINUTE);
    assert.equal(tab.sent, 1, block);
  }
});

test('대표 창이 바뀌어도 이미 정한 막은 창을 이어받는다', async () => {
  const { bench, tab } = await stoppedTab({ max: b => fiveHourFull(b, HOUR), pro: b => fiveHourFull(b, 4 * HOUR) });
  await bench.pass(30 * MINUTE);
  await bench.changeLeader();
  await bench.pass(30 * MINUTE);
  bench.server.limits.set('max', afterReset(bench));
  await bench.pass(3 * MINUTE);
  assert.deepEqual([tab.sent, bench.swaps.length], [1, 0]);
});

test('첫 조회가 되기 전에 리셋이 지나도(맥이 잠듦 · 대표 창이 바뀜) 풀린 것으로 보고 한 번 간다', async () => {
  const bench = await Bench.open(['max', 'pro']);
  bench.server.limits.set('max', 'offline').set('pro', { sevenDay: [100, bench.now + 2 * DAY] });
  await bench.tick();
  const tab = bench.tab('one');
  tab.hitLimit();
  await bench.tick();
  await bench.changeLeader();
  bench.now += 2 * HOUR;
  bench.server.limits.set('max', { fiveHour: [1, bench.now + 4 * HOUR], sevenDay: [96, bench.now + DAY] });
  await bench.pass(3 * MINUTE);
  assert.deepEqual([tab.sent, bench.swaps.length], [1, 0]);
});

test('첫 조회가 리셋 뒤이고 서버가 새 리셋 시각을 주지 않아도, 탭이 들고 온 시각으로 풀린 것을 알아 한 번 간다', async () => {
  const bench = await Bench.open(['max', 'pro']);
  bench.server.limits.set('max', 'offline').set('pro', { sevenDay: [100, bench.now + 2 * DAY] });
  await bench.tick();
  const tab = bench.tab('one');
  tab.hitLimit({ fiveHour: [97, bench.now + HOUR], sevenDay: [40, bench.now + 3 * DAY] });
  await bench.tick();
  bench.now += 2 * HOUR;
  bench.server.limits.set('max', { fiveHour: [0, undefined], sevenDay: [40, bench.now + 3 * DAY] });
  await bench.pass(3 * MINUTE);
  assert.deepEqual([tab.sent, bench.swaps.length], [1, 0]);
});

test('막 시작한 창의 리셋 시각이 올림돼 있어도, 그 창이 그 사이 풀렸다고 보지 않는다', async () => {
  const bench = await Bench.open(['max', 'pro']);
  bench.server.limits.set('max', { fiveHour: [3, bench.now + 5 * HOUR + 50 * MINUTE] }).set('pro', fiveHourFull(bench, 4 * HOUR));
  await bench.tick();
  const tab = bench.tab('one');
  tab.hitLimit();
  await bench.pass(10 * MINUTE);
  assert.deepEqual([tab.sent, tab.isWaiting], [0, true]);
});

test('방금 조회한 값이 있어도, 새로 멈춘 탭의 막은 창은 그 뒤의 조회로 정한다', async () => {
  const bench = await Bench.open(['max', 'pro']);
  bench.server.limits.set('max', { fiveHour: [90, bench.now + HOUR] }).set('pro', fiveHourFull(bench, 4 * HOUR));
  await bench.tick();
  bench.tab('one').hitLimit();
  await bench.tick();
  bench.server.limits.set('max', fiveHourFull(bench, HOUR));
  const second = bench.tab('two');
  second.hitLimit();
  await bench.tick();
  assert.deepEqual(bench.state().waits['two']?.blocked?.map(({ name }) => name), ['fiveHour']);
});

test('V13 바꿀 계정이 없으면 지금 계정 그대로이고, 가장 이른 리셋을 적으며, 새 요청은 재조회 없이 쌓인다', async () => {
  const bench = await Bench.open(['max', 'pro']);
  const reset = bench.now + 3 * HOUR;
  bench.server.limits.set('pro', { fiveHour: [97, reset] });
  await bench.tick();
  bench.tab('one').measure({ fiveHour: [96, bench.now + 4 * HOUR] });
  await bench.pass(2 * MINUTE, 5_000);
  assert.deepEqual([bench.liveOwner, bench.state().shortage], ['max', { earliestReset: reset, willResume: false }]);
  const asked = bench.server.count('usage', 'pro');
  const second = bench.tab('two');
  second.measure({ fiveHour: [98, bench.now + 4 * HOUR] });
  await bench.pass(5 * MINUTE, 5_000);
  assert.deepEqual([bench.server.count('usage', 'pro'), second.hasRequest, bench.server.count('usage', 'max')], [asked, true, 0]);
});

const reopenings: Record<string, (bench: Bench) => Promise<unknown>> = {
  '보류를 풀면': bench => bench.engine.registry.change('uuid-pro', { isPaused: false }),
  '임계를 올리면': bench => bench.engine.registry.change('uuid-low', { thresholds: { fiveHour: 99 } }),
};

for (const [name, reopen] of Object.entries(reopenings)) {
  test(`V13 후보 없음으로 기다리다 ${name} 곧바로 다시 본다`, async () => {
    const bench = await Bench.open(['max', 'pro', 'low']);
    await bench.engine.registry.change('uuid-pro', { isPaused: true });
    bench.server.limits.set('pro', free).set('low', { fiveHour: [97, bench.now + 3 * HOUR] });
    await bench.tick();
    bench.tab('one').measure({ fiveHour: [96, bench.now + 4 * HOUR] });
    await bench.pass(2 * MINUTE);
    assert.equal(bench.liveOwner, 'max');
    await reopen(bench);
    await bench.tick();
    assert.deepEqual([bench.liveOwner !== 'max', bench.state().shortage], [true, undefined]);
  });
}

test('V13 정기 조회에서 후보가 생기면 다시 본다', async () => {
  const bench = await Bench.open(['max', 'pro']);
  bench.server.limits.set('pro', { fiveHour: [97, bench.now + 3 * HOUR] });
  await bench.tick();
  bench.tab('one').measure({ fiveHour: [96, bench.now + 4 * HOUR] });
  await bench.tick();
  bench.server.limits.set('pro', free);
  await bench.pass(9 * MINUTE);
  assert.equal(bench.liveOwner, 'max');
  await bench.pass(3 * MINUTE);
  assert.equal(bench.liveOwner, 'pro');
});

test('V13 다시 볼 때 요청을 낸 창이 모두 리셋됐으면 교체하지 않고 버린다', async () => {
  const bench = await Bench.open(['max', 'pro']);
  bench.server.limits.set('pro', { fiveHour: [97, bench.now + 3 * HOUR] });
  await bench.tick();
  const tab = bench.tab('one');
  tab.measure({ fiveHour: [96, bench.now + 2 * HOUR] });
  await bench.pass(2 * HOUR, 5 * MINUTE);
  bench.server.limits.set('pro', free);
  await bench.pass(15 * MINUTE);
  assert.deepEqual([bench.swaps.length, tab.hasRequest, bench.state().shortage], [0, false, undefined]);
});

test('V13 리셋 시각을 모르는 요청도 창 길이가 지나면 버린다', async () => {
  const bench = await Bench.open(['max', 'pro']);
  bench.tab('one').measure({ fiveHour: [96, undefined] }, bench.now - 5 * HOUR);
  bench.server.limits.set('pro', free);
  await bench.tick();
  assert.deepEqual([bench.swaps.length, bench.liveOwner], [0, 'max']);
});

test('V13 재조회 실패가 섞였으면 60초마다 다시 본다', async () => {
  const bench = await Bench.open(['max', 'pro']);
  bench.server.limits.set('pro', 503);
  await bench.tick();
  bench.tab('one').measure({ fiveHour: [96, bench.now + 4 * HOUR] });
  await bench.pass(MINUTE, 5_000);
  const asked = bench.server.count('usage', 'pro');
  await bench.pass(3 * MINUTE, 5_000);
  assert.equal(bench.server.count('usage', 'pro') - asked, 3);
});

test('V11 창 둘 · 탭 넷이 함께 요청해도 교체는 한 번이고, 교체 뒤 도착한 옛 계정의 측정으로는 바꾸지 않는다', async () => {
  const bench = await Bench.open(['max', 'pro', 'low']);
  bench.server.limits.set('pro', free).set('low', free).set('max', { fiveHour: [99, bench.now + HOUR] });
  await bench.tick();
  const other = bench.newEngine();
  const startedAt = bench.now;
  for (const id of ['a', 'b', 'c', 'd']) bench.tab(id).measure({ fiveHour: [96, bench.now + HOUR] });
  await Promise.all([bench.tick(), other.lead().then(() => other.tick())]);
  assert.equal(bench.swaps.length, 1);
  bench.tab('e').measure({ fiveHour: [99, bench.now + HOUR] }, startedAt);
  bench.tab('f').measure({ fiveHour: [99, bench.now + HOUR] }, bench.now + 15_000);
  await bench.pass(5 * MINUTE);
  assert.deepEqual([bench.swaps.length, bench.liveOwner], [1, 'pro']);
  bench.tab('g').measure({ fiveHour: [99, bench.now + HOUR] });
  await bench.tick();
  assert.deepEqual([bench.swaps.length, bench.liveOwner], [2, 'low']);
});

test('«점검 전»인 동안에는 한도로 멈춘 탭을 그만두지 않고, 점검되면 교체해 이어 간다', async () => {
  const bench = await Bench.open(['max', 'pro']);
  const weekFull: Limits = { sevenDay: [100, bench.now + 2 * DAY] };
  bench.server.limits.set('max', weekFull).set('pro', free);
  await bench.tick();
  bench.write('sessions/new.json', { at: bench.now + 5 * MINUTE, version: '1.0.0', rateLimits: [] });
  const tab = bench.tab('one');
  tab.hitLimit(weekFull);
  await bench.pass(5 * MINUTE);
  assert.deepEqual([bench.state().check.kind, tab.isWaiting, bench.swaps.length], ['unavailable', true, 0]);
  await bench.dir.removeFile('sessions/new.json');
  await bench.pass(3 * MINUTE);
  assert.deepEqual([tab.sent, bench.liveOwner], [1, 'pro']);
});

test('쓰는 중이라 깨진 요청 파일은 버리지 않고 다음에 다시 읽는다', async () => {
  const bench = await Bench.open(['max', 'pro']);
  bench.server.limits.set('pro', free);
  await bench.tick();
  bench.write('requests/one.json', '');
  await bench.tick();
  assert.deepEqual([bench.swaps.length, bench.tab('one').hasRequest], [0, true]);
  bench.tab('one').measure({ fiveHour: [96, bench.now + HOUR] });
  await bench.tick();
  assert.equal(bench.liveOwner, 'pro');
});
