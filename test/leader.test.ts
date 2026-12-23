import assert from 'node:assert/strict';
import { existsSync, mkdirSync, statSync, utimesSync } from 'node:fs';
import { test } from 'node:test';
import type { LockTiming } from '../src/claude/locks';
import { Leader, NotLeading } from '../src/engine/leader';
import { StateDir } from '../src/engine/stateDir';
import { temporaryDir } from '../support/logins';

const PATIENT: LockTiming = { waitMs: 3_000, touchMs: 1_000, retryMs: 2 };

function setUp(count: number): { state: StateDir; windows: Leader[]; age: (ms: number) => void } {
  const state = new StateDir(temporaryDir());
  const windows = Array.from({ length: count }, (_, at) => new Leader(state, PATIENT, `창 ${at}`));
  const age = (ms: number): void => {
    const at = new Date(Date.now() - ms);
    utimesSync(state.pathOf('leader.lock'), at, at);
  };
  return { state, windows, age };
}

const leading = async (windows: readonly Leader[]): Promise<number> =>
  (await Promise.all(windows.map(window => window.isLeading()))).filter(Boolean).length;

test('창 열둘이 한꺼번에 시작해도 대표는 하나다', async () => {
  const { windows } = setUp(12);
  const results = await Promise.all(windows.map(window => window.lead()));
  assert.deepEqual([results.filter(Boolean).length, await leading(windows)], [1, 1]);
});

test('대표가 멈춘 지 30초가 넘으면 창 열둘 중 하나만 넘겨받고, 앞 대표는 대표가 아니다', async () => {
  const { windows, age, state } = setUp(13);
  const [first, ...others] = windows as [Leader, ...Leader[]];
  await first.lead();
  age(31_000);
  const results = await Promise.all(others.map(window => window.lead()));
  assert.deepEqual([results.filter(Boolean).length, await leading(windows), await first.isLeading()], [1, 1, false]);
  assert.equal(await first.lead(), false);
  await assert.rejects(first.mustLead(), NotLeading);
  assert.equal(existsSync(state.pathOf('leader-takeover.lock')), false);
});

test('대표가 살아 있으면 넘겨받지 않고, 대표는 부를 때마다 시각을 새로 한다', async () => {
  const { windows, age, state } = setUp(2);
  const [first, second] = windows as [Leader, Leader];
  await first.lead();
  age(29_000);
  assert.equal(await second.lead(), false);
  assert.equal(await first.lead(), true);
  assert.ok(Date.now() - statSync(state.pathOf('leader.lock')).mtimeMs < 5_000);
});

test('대표가 내놓으면 다른 창이 곧바로 이어받고, 대표가 아닌 창은 내놓게 하지 못한다', async () => {
  const { windows } = setUp(2);
  const [first, second] = windows as [Leader, Leader];
  await first.lead();
  await second.resign();
  assert.equal(await first.isLeading(), true);
  await first.resign();
  assert.deepEqual([await second.lead(), await first.isLeading()], [true, false]);
});

test('잡다가 죽어 주인 없는 잠금도 30초가 지나면 넘겨받는다', async () => {
  const { windows, age, state } = setUp(1);
  const [only] = windows as [Leader];
  mkdirSync(state.pathOf('leader.lock'));
  assert.equal(await only.lead(), false);
  age(31_000);
  assert.equal(await only.lead(), true);
});
