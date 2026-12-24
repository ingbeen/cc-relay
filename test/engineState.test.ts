import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { readView } from '../mod/hooks/exchange';
import { isSwapAllowed, keepAnswer, StateFile } from '../src/engine/engineState';
import { NotLeading } from '../src/engine/leader';
import { StateDir } from '../src/engine/stateDir';
import { temporaryDir } from '../support/logins';

const lead = async (): Promise<void> => undefined;

test('이어받으면 앞 대표 창의 상태를 읽되, 형식 점검은 다시 한다', async () => {
  const dir = new StateDir(temporaryDir());
  const first = new StateFile(dir, lead);
  first.data.failures = 2;
  first.data.check = { kind: 'passed' };
  first.data.passedVersions = ['1.0.0'];
  await first.save();
  const second = new StateFile(dir, lead);
  await second.load();
  assert.deepEqual([second.data.failures, second.data.check, second.data.passedVersions], [2, { kind: 'pending' }, ['1.0.0']]);
});

test('상태 파일이 없거나 깨졌거나 다른 형식이면 처음 상태로 시작한다', async () => {
  for (const stored of [undefined, 'null', '{"format":0,"failures":3}', '{"FAKE']) {
    const dir = new StateDir(temporaryDir());
    if (stored !== undefined) await dir.writeJson('state.json', stored).then(() => import('node:fs/promises')).then(fs => fs.writeFile(dir.pathOf('state.json'), stored));
    const file = new StateFile(dir, lead);
    await file.load();
    assert.deepEqual([file.data.failures, file.data.answers], [0, {}]);
  }
});

test('대표 창이 아니면 쓰지 않는다', async () => {
  const dir = new StateDir(temporaryDir());
  const file = new StateFile(dir, async () => Promise.reject(new NotLeading()));
  await assert.rejects(file.save(), NotLeading);
  assert.equal(await dir.readJson('state.json'), undefined);
});

test('자동 교체는 점검을 통과했고 멈추지 않았을 때만 한다', () => {
  const { data } = new StateFile(new StateDir(temporaryDir()), lead);
  const stop = { kind: 'failures', reason: '', at: 0 } as const;
  const checks = [{ kind: 'pending' }, { kind: 'failed', reason: '' }, { kind: 'unavailable', reason: '' }, { kind: 'passed' }] as const;
  assert.deepEqual(checks.map(check => isSwapAllowed({ ...data, check })), [false, false, false, true]);
  assert.equal(isSwapAllowed({ ...data, check: { kind: 'passed' }, stop }), false);
});

test('답은 최근 것 쉰 개만 두고, 같은 탭의 새 답은 가장 새것으로 친다', () => {
  const answers: Record<string, number> = {};
  for (let at = 0; at < 50; at += 1) keepAnswer(answers, `t${at}`, at);
  keepAnswer(answers, 't0', 100);
  keepAnswer(answers, 'new', 101);
  assert.equal(Object.keys(answers).length, 50);
  assert.deepEqual([answers['t0'], answers['t1'], answers['t2'], answers['new']], [100, undefined, 2, 101]);
});

test('엔진이 쓴 상태를 mod 가 읽는다 — 형식 번호가 같다', async () => {
  const dir = new StateDir(temporaryDir());
  await new StateFile(dir, lead).save();
  assert.notEqual(readView(readFileSync(dir.pathOf('state.json'), 'utf8')), undefined);
});
