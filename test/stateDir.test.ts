import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import { StateDir, StateError, stateRoot } from '../src/engine/stateDir';
import { fakeLogin, temporaryDir } from '../support/logins';

const setUp = (): StateDir => new StateDir(path.join(temporaryDir(), 'Application Support', 'cc-relay'));
const modeOf = (file: string): number => statSync(file).mode & 0o777;

test('상태 폴더는 사용자의 Application Support 아래다', () => {
  assert.equal(stateRoot('/Users/someone'), '/Users/someone/Library/Application Support/cc-relay');
});

test('쓴 것을 그대로 읽고, 나만 읽을 수 있으며, 임시 파일이 남지 않는다', async () => {
  const state = setUp();
  await state.writeJson('state.json', { a: [1, null, '글'] });
  await state.writeJson('sessions/one.json', { b: 2 });
  assert.deepEqual(await state.readJson('state.json'), { a: [1, null, '글'] });
  assert.deepEqual(await state.readJson('sessions/one.json'), { b: 2 });
  assert.deepEqual([modeOf(state.root), modeOf(state.pathOf('state.json'))], [0o700, 0o600]);
  assert.deepEqual(readdirSync(state.root).sort(), ['sessions', 'state.json']);
});

test('없는 파일은 «없음», 깨진 파일은 오류다', async () => {
  const state = setUp();
  assert.equal(await state.readJson('none.json'), undefined);
  await state.writeJson('broken.json', {});
  writeFileSync(state.pathOf('broken.json'), '{"FAKE');
  await assert.rejects(state.readJson('broken.json'), (error: Error) => error instanceof StateError && !error.message.includes('FAKE'));
});

const leaks: Record<string, unknown> = {
  '로그인 통째': { claudeAiOauth: fakeLogin('max') },
  '토큰 칸 하나': { account: { accessToken: 'FAKE' } },
  '갱신 토큰 칸': { refreshToken: 'FAKE' },
  'MCP 로그인': { mcpOAuth: {} },
  '글자로 감싼 로그인': { reason: JSON.stringify({ refreshToken: 'FAKE' }) },
  '토큰 글자': { reason: 'sk-ant-FAKE' },
};

for (const [name, value] of Object.entries(leaks)) {
  test(`로그인 정보는 쓰지 않고, 앞의 내용도 그대로 둔다 — ${name}`, async () => {
    const state = setUp();
    await state.writeJson('state.json', { kept: true });
    await assert.rejects(state.writeJson('state.json', value), (error: Error) => error instanceof StateError && !error.message.includes('FAKE'));
    assert.deepEqual(JSON.parse(readFileSync(state.pathOf('state.json'), 'utf8')), { kept: true });
  });
}

test('키 이름만 든 실패 이유는 쓸 수 있다', async () => {
  const state = setUp();
  const reason = 'claudeAiOauth 의 모양이 다릅니다: refreshToken';
  await state.writeJson('state.json', { reason });
  assert.deepEqual(await state.readJson('state.json'), { reason });
});

test('줄을 덧붙이면 앞의 줄이 남고 나만 읽을 수 있으며, 로그인 정보는 덧붙이지 않는다', async () => {
  const state = setUp();
  await state.appendLine('log.jsonl', { a: 1 });
  await state.appendLine('log.jsonl', { a: 2 });
  await assert.rejects(state.appendLine('log.jsonl', { refreshToken: 'FAKE' }), StateError);
  assert.equal(readFileSync(state.pathOf('log.jsonl'), 'utf8'), '{"a":1}\n{"a":2}\n');
  assert.equal(modeOf(state.pathOf('log.jsonl')), 0o600);
});

test('폴더의 JSON 파일만 이름순으로 내고, 없는 폴더는 비어 있으며, 없는 파일을 지워도 된다', async () => {
  const state = setUp();
  assert.deepEqual(await state.jsonNamesIn('requests'), []);
  for (const name of ['requests/b.json', 'requests/a.json', 'requests/c.json.tmp']) await state.writeJson(name, {});
  assert.deepEqual(await state.jsonNamesIn('requests'), ['requests/a.json', 'requests/b.json']);
  await state.removeFile('requests/a.json');
  await state.removeFile('requests/a.json');
  assert.deepEqual(await state.jsonNamesIn('requests'), ['requests/b.json']);
});

test('상태 폴더가 아직 없어도 잠금을 잡고, 끝나면 놓는다', async () => {
  const state = setUp();
  const isHeld = await state.withLock('one.lock', async () => existsSync(state.pathOf('one.lock')));
  assert.deepEqual([isHeld, existsSync(state.pathOf('one.lock'))], [true, false]);
});
