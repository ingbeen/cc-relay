import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import { checkFormat, type FormatCheckInput } from '../src/claude/formatCheck';
import { Keychain } from '../src/claude/keychain';
import { claudePlaces } from '../src/claude/paths';
import { FakeSecurity } from '../support/fakeSecurity';
import { fakeAccount, fakeLogin, temporaryDir } from '../support/logins';

const GOOD = JSON.stringify({ mcpOAuth: {}, claudeAiOauth: fakeLogin('max') });
const LOCKS = 'x.oauth_refresh.lock\0.storage-write.lock\0';

interface Machine {
  readonly login?: string | null;
  readonly config?: string;
  readonly binary?: string;
}

function setUp({ login = GOOD, config, binary = LOCKS }: Machine = {}): { security: FakeSecurity; input: FormatCheckInput } {
  const home = temporaryDir();
  const places = claudePlaces({ USER: 'someone' }, home);
  writeFileSync(places.configFile, config ?? JSON.stringify({ oauthAccount: fakeAccount('max') }));
  const file = path.join(home, 'claude-binary');
  writeFileSync(file, binary);
  const security = new FakeSecurity();
  if (login !== null) security.items.set(FakeSecurity.key(places.credentialService, 'someone'), login);
  const input = { keychain: new Keychain(security.run), places, newVersions: ['2.1.354'], binaries: [{ version: '2.1.354', file }] };
  return { security, input };
}

test('아는 모양이면 통과한다', async () => {
  assert.deepEqual(await checkFormat(setUp().input), { kind: 'passed' });
});

const failures: Record<string, { machine: Machine; reason: RegExp }> = {
  '로그인 항목이 없음': { machine: { login: null }, reason: /로그인 항목이 없습니다/ },
  '모르는 최상위 키': { machine: { login: JSON.stringify({ claudeAiOauth: fakeLogin('max'), newThing: 1 }) }, reason: /newThing/ },
  '로그인 항목이 JSON 이 아님': { machine: { login: 'FAKE-ACCESS' }, reason: /JSON/ },
  '설정 파일에 계정 정보가 없음': { machine: { config: '{"x":"FAKE"}' }, reason: /oauthAccount/ },
  '실행 파일에 잠금 이름 하나가 없음': { machine: { binary: '.oauth_refresh.lock' }, reason: /2\.1\.354.*\.storage-write\.lock$/ },
};

for (const [name, { machine, reason }] of Object.entries(failures)) {
  test(`실패 — ${name}`, async () => {
    const result = await checkFormat(setUp(machine).input);
    assert.equal(result.kind, 'failed');
    assert.match('reason' in result ? result.reason : '', reason);
    assert.equal(JSON.stringify(result).includes('FAKE'), false);
  });
}

test('키체인이 잠겨 읽지 못하면 실패가 아니라 «못 함»이다', async () => {
  const { security, input } = setUp();
  security.next = { code: 51, stdout: '' };
  assert.equal((await checkFormat(input)).kind, 'unavailable');
});

test('로그인을 확인하지 못해도 잠금 이름이 없는 판은 알린다 — 그 사이에만 보고한 판을 놓치지 않는다', async () => {
  for (const login of [GOOD, null]) {
    const { security, input } = setUp({ login, binary: '.oauth_refresh.lock' });
    if (login !== null) security.next = { code: 51, stdout: '' };
    const result = await checkFormat(input);
    assert.deepEqual(result.kind === 'failed' && result.versions, ['2.1.354']);
  }
});

test('실행 파일을 찾지 못한 것보다 로그인의 문제를 먼저 알린다', async () => {
  const { input } = setUp({ login: null });
  assert.equal((await checkFormat({ ...input, binaries: [] })).kind, 'failed');
});

test('새 판의 실행 파일을 찾거나 읽지 못하면 «못 함»이다', async () => {
  const { input } = setUp();
  assert.equal((await checkFormat({ ...input, binaries: [] })).kind, 'unavailable');
  assert.equal((await checkFormat({ ...input, binaries: [{ version: '2.1.354', file: '/nonexistent' }] })).kind, 'unavailable');
});

test('찾지 못한 판이 섞여 있어도 나머지를 모두 보고, 잠금 이름이 없는 판을 빠짐없이 알린다', async () => {
  const { input } = setUp({ binary: '.oauth_refresh.lock' });
  const [{ file = '' } = {}] = input.binaries;
  const result = await checkFormat({ ...input, newVersions: ['1.0.0', '2.0.0', '3.0.0'], binaries: ['2.0.0', '3.0.0'].map(version => ({ version, file })) });
  assert.deepEqual(result.kind === 'failed' && result.versions, ['2.0.0', '3.0.0']);
});

test('이미 통과한 판만 쓰면 실행 파일을 읽지 않는다', async () => {
  const { input } = setUp();
  assert.deepEqual(await checkFormat({ ...input, newVersions: [], binaries: [] }), { kind: 'passed' });
});
