import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SignInResult } from '../src/accounts/signin';
import type { MenuAsk } from '../src/engine/mailbox';
import { COMMANDS } from '../src/ui/commands';
import { Menu, type MenuItem, type MenuParts, type Screen } from '../src/ui/menu';
import { timeText } from '../src/ui/notify';
import { Bench, DAY, HOUR, MINUTE } from '../support/bench';
import { fakeAccount } from '../support/logins';

interface Desk {
  readonly bench: Bench;
  readonly parts: MenuParts;
  readonly menu: Menu;
  readonly shown: { readonly title: string; readonly hint: string; readonly items: readonly MenuItem[] }[];
  readonly warnings: string[];
  readonly questions: string[];
  readonly asked: MenuAsk[];
  readonly play: (steps: readonly (string | RegExp)[], typed?: readonly (string | undefined)[], isSure?: boolean, begin?: () => Promise<void>) => Promise<void>;
  signIn: () => Promise<SignInResult>;
}

async function setUp(owners: readonly string[] = ['max', 'pro']): Promise<Desk> {
  const bench = await Bench.open(owners);
  bench.server.limits.set('pro', { fiveHour: [7, bench.now + 3 * HOUR], sevenDay: [5, bench.now + 4 * DAY] });
  await bench.tick();
  const { engine } = bench;
  const [shown, warnings, questions, asked]: [Desk['shown'], string[], string[], MenuAsk[]] = [[], [], [], []];
  let [steps, typed, isSure]: [(string | RegExp)[], (string | undefined)[], boolean] = [[], [], false];
  const screen: Screen = {
    pick: async (title, hint, items) => {
      shown.push({ title, hint, items });
      const step = steps.shift();
      if (step === undefined) return undefined;
      const found = items.find(({ label, run }) => run !== undefined && (typeof step === 'string' ? label.includes(step) : step.test(label)));
      assert.ok(found, `${title} 에 ${String(step)} 이(가) 없음: ${items.map(({ label }) => label).join(' | ')}`);
      return found;
    },
    type: async (_title, _hint, value, problemOf) => {
      const text = typed.shift();
      if (text !== undefined) assert.equal(problemOf(text), undefined, `${value} → ${text}`);
      return text;
    },
    confirm: async (question, detail) => (questions.push(`${question} ${detail}`), isSure),
    warn: message => void warnings.push(message),
    busy: async (_title, work) => work(),
  };
  const parts: MenuParts = {
    screen,
    now: () => bench.now,
    signIn: () => desk.signIn(),
    engine: {
      registry: engine.registry,
      look: () => engine.look(),
      forget: uuid => engine.forget(uuid),
      ask: async request => {
        asked.push(request);
        let isDone = false;
        const answer = engine.ask(request).finally(() => (isDone = true));
        while (!isDone) await bench.tick(0);
        return answer;
      },
    },
  };
  const desk: Desk = {
    bench, parts, shown, warnings, questions, asked,
    signIn: async () => ({ kind: 'cancelled' }),
    menu: new Menu(parts),
    play: async (nextSteps, nextTyped = [], nextSure = false, begin = () => desk.menu.open()) => {
      [steps, typed, isSure] = [[...nextSteps], [...nextTyped], nextSure];
      shown.length = 0;
      await begin();
      assert.deepEqual([steps, typed], [[], []], '남은 단계');
    },
  };
  return desk;
}

const accountLabels = ({ shown }: Desk): string[] => (shown[0]?.items ?? []).filter(({ detail, description }) => detail !== undefined && description !== undefined).map(({ label }) => label);
const accountOf = async ({ bench }: Desk, uuid: string): Promise<Record<string, unknown>> =>
  ({ ...(await bench.engine.registry.read()).accounts.find(account => account.uuid === uuid) });

test('V14 계정마다 이름 · 요금제 · 두 사용량 · 두 리셋 · 상태가 모두 보이고, 사용 중인 계정이 맨 위다', async () => {
  const desk = await setUp();
  const { bench } = desk;
  bench.tab('one').measure({ fiveHour: [42, bench.now + HOUR], sevenDay: [18, bench.now + 2 * DAY] });
  await bench.tick();
  const { readings } = bench.state();
  const resetOf = (uuid: string, name: 'fiveHour' | 'sevenDay'): string => timeText(readings[uuid]?.usage?.[name]?.resetsAt ?? 0, bench.now);
  await desk.play([]);
  assert.deepEqual(desk.shown[0]?.items.slice(0, 2).map(({ label, description, detail }) => [label, description, detail]), [
    ['$(circle-filled) max · 5시간 42% · 주간 18%', '사용 중', `Max · 5시간 리셋 ${resetOf('uuid-max', 'fiveHour')} · 주간 리셋 ${resetOf('uuid-max', 'sevenDay')}`],
    ['$(circle-outline) pro · 5시간 7% · 주간 5%', '대기', `Max · 5시간 리셋 ${resetOf('uuid-pro', 'fiveHour')} · 주간 리셋 ${resetOf('uuid-pro', 'sevenDay')}`],
  ]);
});

test('V14 나머지는 바꿀 차례대로다 — 순서, 남은 한도, 임계를 넘은 계정, 재로그인 필요, 보류', async () => {
  const desk = await setUp(['max', 'off', 'lost', 'full', 'later', 'small', 'big']);
  const { bench } = desk;
  const { registry } = bench.engine;
  await registry.change('uuid-off', { isPaused: true });
  await registry.change('uuid-lost', { needsLogin: true });
  await registry.change('uuid-later', { order: 2 });
  bench.server.limits.set('full', { fiveHour: [97, bench.now + HOUR] }).set('small', { fiveHour: [60] }).set('big', { fiveHour: [20] }).set('later', { fiveHour: [1] });
  await bench.pass(11 * MINUTE);
  await desk.play([]);
  const names = accountLabels(desk).map(label => /\) (\w+) /.exec(label)?.[1]);
  assert.deepEqual(names, ['max', 'big', 'small', 'later', 'full', 'lost', 'off']);
  const statuses = desk.shown[0]?.items.slice(0, 7).map(({ description }) => description);
  assert.deepEqual(statuses, ['사용 중', '대기', '대기', '대기', '임계', '재로그인 필요', '보류']);
});

test('임계는 계정별 값으로 보고, 리셋된 창으로는 임계라고 하지 않는다', async () => {
  const desk = await setUp();
  const { bench } = desk;
  await bench.engine.registry.change('uuid-pro', { thresholds: { fiveHour: 5 } });
  const statusNow = async (): Promise<string | undefined> => (await desk.play([]), desk.shown[0]?.items[1]?.description);
  assert.equal(await statusNow(), '임계');
  bench.now += 4 * HOUR;
  assert.equal(await statusNow(), '대기');
  assert.match(desk.shown[0]?.items[1]?.detail ?? '', /5시간 리셋됨/);
});

test('주간만 임계를 넘어도 임계다', async () => {
  const desk = await setUp();
  await desk.bench.engine.registry.change('uuid-pro', { thresholds: { sevenDay: 5 } });
  await desk.play([]);
  assert.equal(desk.shown[0]?.items[1]?.description, '임계');
  await desk.play([') pro ']);
  assert.match(desk.shown[1]?.items.find(({ label }) => label.includes('교체'))?.description ?? '', /임계를 넘은 계정입니다 — 쓸 수 있는 다른 계정이 있으면/);
});

test('조회가 막 실패했어도 앞의 값이 지난 값이라고 밝힌다', async () => {
  const desk = await setUp();
  const { bench } = desk;
  bench.server.limits.set('pro', 503);
  await bench.pass(10 * MINUTE);
  await desk.play([]);
  assert.match(desk.shown[0]?.items[1]?.detail ?? '', /10분 전 값\(조회 실패/);
});

test('V15 조회에 실패한 계정은 마지막 값과 그 나이 · 까닭을 보이고, 한 번도 못 읽었으면 까닭만 보인다', async () => {
  const desk = await setUp(['max', 'pro', 'low']);
  const { bench } = desk;
  bench.server.limits.set('pro', 503).set('low', 429);
  await bench.pass(31 * MINUTE);
  await desk.play([]);
  const pro = desk.shown[0]?.items.find(({ label }) => label.includes(') pro '));
  assert.match(pro?.label ?? '', /5시간 7% · 주간 5%/);
  assert.match(pro?.detail ?? '', /31분 전 값\(조회 실패: .*503/);
  bench.write('state.json', { ...bench.state(), readings: { 'uuid-low': { triedAt: bench.now, failure: { kind: 'unavailable', reason: '서버에 닿지 못했습니다', since: 1 } } } });
  await desk.play([]);
  const low = desk.shown[0]?.items.find(({ label }) => label.includes(') low '));
  assert.deepEqual([low?.label.includes('– · 주간 –'), low?.detail], [true, 'Max · 조회 실패: 서버에 닿지 못했습니다']);
});

test('지금 계정의 값이 오래됐으면 나이를 보인다', async () => {
  const desk = await setUp();
  const { bench } = desk;
  bench.tab('one').measure({ fiveHour: [42, bench.now + 5 * HOUR] });
  await bench.tick();
  const detailNow = async (): Promise<string> => (await desk.play([]), desk.shown[0]?.items[0]?.detail ?? '');
  assert.doesNotMatch(await detailNow(), /전 값/);
  bench.now += 3 * HOUR;
  assert.match(await detailNow(), /3시간 전 값$/);
});

test('V16 메뉴에서 고른 계정으로 바꾸고, 창을 닫는다', async () => {
  const desk = await setUp();
  await desk.play([') pro ', '지금 이 계정으로 교체']);
  assert.deepEqual([desk.bench.liveOwner, desk.warnings, desk.shown.length], ['pro', [], 2]);
});

test('V16 거부되면 까닭을 백틱 없이 보인다', async () => {
  const desk = await setUp();
  desk.bench.write('state.json', { ...desk.bench.state(), stop: { kind: 'mixed', reason: '`/login` 으로 다시 로그인하세요', at: 1 } });
  await desk.bench.changeLeader();
  await desk.play([') pro ', '지금 이 계정으로 교체']);
  assert.deepEqual([desk.bench.liveOwner, desk.warnings], ['max', ['바꾸지 않았습니다 — /login 으로 다시 로그인하세요']]);
});

test('사용 중인 계정에는 «지금 이 계정으로 교체»가 없다', async () => {
  const desk = await setUp();
  await desk.play([') max ']);
  assert.equal(desk.shown[1]?.items.some(({ label }) => label.includes('교체')), false);
});

test('V16 보류하면 빠지고 재개하면 돌아오며, 메뉴로 되돌아온다', async () => {
  const desk = await setUp();
  await desk.play([') pro ', '보류']);
  assert.equal((await accountOf(desk, 'uuid-pro'))['isPaused'], true);
  assert.deepEqual(desk.shown.map(({ title }) => title).filter(title => title === 'cc-relay 계정').length, 2);
  assert.equal(desk.shown.at(-1)?.items[1]?.description, '보류');
  await desk.play([') pro ', '재개']);
  assert.equal((await accountOf(desk, 'uuid-pro'))['isPaused'], false);
});

test('V16 계정의 임계는 고른 창만 바뀌고, 기본값으로 되돌릴 수 있다', async () => {
  const desk = await setUp();
  await desk.play([') pro ', '임계', '5시간'], ['80']);
  assert.deepEqual((await accountOf(desk, 'uuid-pro'))['thresholds'], { fiveHour: 80 });
  await desk.play([') pro ', '임계', '주간'], ['90']);
  assert.deepEqual((await accountOf(desk, 'uuid-pro'))['thresholds'], { fiveHour: 80, sevenDay: 90 });
  await desk.play([') pro ', '임계', '기본값으로']);
  assert.deepEqual((await accountOf(desk, 'uuid-pro'))['thresholds'], {});
});

test('V16 순서와 별칭을 바꾸고, 별칭을 비우면 이메일 앞부분으로 돌아간다', async () => {
  const desk = await setUp();
  await desk.play([') pro ', '순서'], ['3']);
  await desk.play([') pro ', '별칭'], ['  회의용 ']);
  const { order, alias } = await accountOf(desk, 'uuid-pro');
  assert.deepEqual([order, alias], [3, '회의용']);
  await desk.play([') 회의용 ', '별칭'], [' ']);
  await desk.play([') pro ']);
  assert.equal((await accountOf(desk, 'uuid-pro'))['alias'], undefined);
});

test('V16 기본 임계 · 인계 기준 · 조회 주기를 바꾼다', async () => {
  const desk = await setUp();
  await desk.play(['기본 임계', '주간'], ['97']);
  await desk.play(['맥락 인계 기준'], ['60']);
  await desk.play(['조회 주기'], ['5']);
  assert.deepEqual((await desk.bench.engine.registry.read()).settings, { thresholds: { fiveHour: 95, sevenDay: 97 }, handoffPercent: 60, pollMinutes: 5 });
});

test('범위를 벗어난 값은 넣는 자리에서 막는다', async () => {
  const desk = await setUp();
  const problems: (string | undefined)[] = [];
  const type: Screen['type'] = async (_title, _hint, _value, problemOf) => {
    problems.push(...['0', '101', '', '9.5', '-1', 'ㅁ', '1', '100'].map(problemOf));
    return undefined;
  };
  await new Menu({ ...desk.parts, screen: { ...desk.parts.screen, type } }).setHandoffPercent();
  assert.deepEqual(problems.map(problem => problem === undefined), [false, false, false, false, false, false, true, true]);
});

test('V16 삭제는 확인해야만 하고, 서버에서 로그아웃하지 않는다고 알린다', async () => {
  const desk = await setUp();
  await desk.play([') pro ', '삭제'], [], false);
  assert.equal((await accountOf(desk, 'uuid-pro'))['uuid'], 'uuid-pro');
  await desk.play([') pro ', '삭제'], [], true);
  assert.deepEqual([await accountOf(desk, 'uuid-pro'), desk.bench.liveOwner], [{}, 'max']);
  assert.match(desk.questions[1] ?? '', /pro 계정을 삭제할까요\?.*로그아웃하지는 않습니다/);
  await desk.play([') max ', '삭제'], [], false);
  assert.match(desk.questions[2] ?? '', /자동 교체를 하지 않습니다/);
});

test('V16 계정을 추가하면 사용량을 새로 조회한 메뉴로 돌아온다', async () => {
  const desk = await setUp();
  desk.bench.server.limits.set('new', { fiveHour: [33] });
  desk.signIn = async () => {
    desk.bench.keep('new');
    return { kind: await desk.bench.engine.registry.recordLogin(fakeAccount('new'), 'pro'), uuid: 'uuid-new' };
  };
  await desk.play(['계정 추가']);
  assert.deepEqual([desk.asked, desk.warnings], [[{ reason: 'refresh' }], []]);
  assert.ok(desk.shown.at(-1)?.items.some(({ label }) => label.includes(') new · 5시간 33%')));
  assert.equal(desk.bench.liveOwner, 'max');
});

test('로그인을 그만두면 조용히 닫고, 실패하면 까닭을 보인다', async () => {
  const desk = await setUp();
  await desk.play(['계정 추가']);
  assert.deepEqual([desk.asked, desk.warnings], [[], []]);
  desk.signIn = async () => ({ kind: 'failed', reason: '다른 로그인이 진행 중입니다' });
  await desk.play(['계정 추가']);
  assert.deepEqual([desk.asked, desk.warnings], [[], ['다른 로그인이 진행 중입니다']]);
});

test('다시 로그인에서 다른 계정으로 로그인했으면 그렇다고 알린다', async () => {
  const desk = await setUp(['max', 'pro', 'low']);
  desk.signIn = async () => ({ kind: 'renewed', uuid: 'uuid-low' });
  await desk.play([') pro ', '다시 로그인']);
  assert.match(desk.warnings.join(), /^pro .*low 계정으로 로그인했습니다/);
  desk.warnings.length = 0;
  desk.signIn = async () => ({ kind: 'renewed', uuid: 'uuid-pro' });
  await desk.play([') pro ', '다시 로그인']);
  assert.deepEqual(desk.warnings, []);
});

test('지금 쓰는 계정으로 다시 로그인했으면, 다음 교체 때 덮인다는 것과 /login 을 알린다 — 처음 등록할 때는 알리지 않는다', async () => {
  const desk = await setUp();
  desk.signIn = async () => ({ kind: 'renewed', uuid: 'uuid-max' });
  for (const steps of [[') max ', '다시 로그인'], ['계정 추가']]) {
    desk.warnings.length = 0;
    await desk.play(steps);
    assert.match(desk.warnings.join('|'), /^지금 쓰는 계정입니다 — [^|]*다음 교체 때 [^|]*덮입니다[^|]*\/login 하세요$/);
  }
  desk.warnings.length = 0;
  await desk.bench.engine.registry.remove('uuid-max');
  desk.signIn = async () => ({ kind: await desk.bench.engine.registry.recordLogin(fakeAccount('max'), 'max'), uuid: 'uuid-max' });
  await desk.play(['계정 추가']);
  assert.deepEqual(desk.warnings, []);
});

test('손볼 것이 있으면 메뉴에 까닭과 함께 보이고, 고르면 그 일을 한다', async () => {
  const desk = await setUp();
  await desk.play([]);
  assert.equal(desk.shown[0]?.items.some(({ label }) => label === '확인할 것'), false);
  desk.bench.write('state.json', { ...desk.bench.state(), stop: { kind: 'failures', reason: '까닭', at: 1 }, failures: 3 });
  await desk.bench.changeLeader();
  await desk.bench.tick();
  await desk.play(['자동 교체 멈춤']);
  assert.deepEqual([desk.asked, desk.bench.state().stop], [[{ reason: 'recheck' }], undefined]);
  assert.match(desk.shown[0]?.items.find(({ label }) => label.includes('멈춤'))?.detail ?? '', /까닭/);
});

test('계정 목록이 깨졌으면 메뉴 대신 까닭을 보인다', async () => {
  const desk = await setUp();
  desk.bench.write('accounts.json', { accounts: 3 });
  await desk.menu.open();
  assert.match(desk.warnings.join(), /계정 목록 파일/);
});

test('명령 팔레트의 «지금 새로고침» · «다시 점검»은 엔진에 묻고 메뉴를 연다', async () => {
  const desk = await setUp();
  await COMMANDS['cc-relay.refresh']?.(desk.menu);
  await COMMANDS['cc-relay.recheck']?.(desk.menu);
  assert.deepEqual([desk.asked.map(({ reason }) => reason), desk.shown.map(({ title }) => title)], [['refresh', 'recheck'], ['cc-relay 계정', 'cc-relay 계정']]);
});

const byPalette = async (desk: Desk, command: string, steps: readonly (string | RegExp)[], typed: readonly string[] = [], isSure = false): Promise<void> =>
  desk.play(steps, typed, isSure, () => COMMANDS[command]?.(desk.menu) ?? Promise.reject(new Error(command)));

test('V16 계정마다의 일도 명령 팔레트에서 바로 한다 — 계정을 고르면 그 일만 하고 닫는다', async () => {
  const desk = await setUp();
  await byPalette(desk, 'cc-relay.pause', [') pro ']);
  assert.deepEqual([(await accountOf(desk, 'uuid-pro'))['isPaused'], desk.shown.length], [true, 1]);
  await byPalette(desk, 'cc-relay.pause', [') pro ']);
  await byPalette(desk, 'cc-relay.thresholds', [') pro ', '5시간'], ['80']);
  await byPalette(desk, 'cc-relay.order', [') pro '], ['3']);
  await byPalette(desk, 'cc-relay.alias', [') pro '], ['회의용']);
  const { isPaused, thresholds, order, alias } = await accountOf(desk, 'uuid-pro');
  assert.deepEqual([isPaused, thresholds, order, alias], [false, { fiveHour: 80 }, 3, '회의용']);
  await byPalette(desk, 'cc-relay.swap', [') 회의용 ']);
  assert.deepEqual([desk.bench.liveOwner, desk.warnings], ['pro', []]);
  await byPalette(desk, 'cc-relay.remove', [') max '], [], true);
  assert.deepEqual(await accountOf(desk, 'uuid-max'), {});
});

test('V16 명령 팔레트의 «다시 로그인»은 고른 계정으로 한다', async () => {
  const desk = await setUp(['max', 'pro', 'low']);
  desk.signIn = async () => ({ kind: 'renewed', uuid: 'uuid-low' });
  await byPalette(desk, 'cc-relay.login', [') pro ']);
  assert.match(desk.warnings.join(), /^pro .*low 계정으로 로그인했습니다/);
});

test('명령 팔레트의 «지금 교체»에는 사용 중인 계정이 없고, 고를 계정이 없으면 까닭을 알린다', async () => {
  const desk = await setUp();
  await byPalette(desk, 'cc-relay.swap', []);
  assert.deepEqual(desk.shown[0]?.items.map(({ label }) => /\) (\w+) /.exec(label)?.[1]), ['pro']);
  await desk.bench.engine.forget('uuid-pro');
  await byPalette(desk, 'cc-relay.swap', []);
  assert.deepEqual([desk.shown.length, desk.warnings.join().includes('계정 추가')], [0, true]);
});
