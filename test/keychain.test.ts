import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Keychain, KeychainError, KeychainValueTooLarge } from '../src/claude/keychain';
import { FakeSecurity } from '../support/fakeSecurity';

const SECRET = 'FAKE-REFRESH-max';
const HEX = Buffer.from(SECRET).toString('hex');
const large = (size: number): string => SECRET + 'm'.repeat(size - SECRET.length);

function setUp(): { security: FakeSecurity; keychain: Keychain } {
  const security = new FakeSecurity();
  return { security, keychain: new Keychain(security.run) };
}

const argumentsOf = ({ calls }: FakeSecurity): string => JSON.stringify(calls.map(({ args }) => args));

test('쓴 값을 그대로 읽는다 — 이름에 공백 · 따옴표가 있어도', async () => {
  const { keychain } = setUp();
  await keychain.write('이름 "따옴표" \\ x', 'someone', SECRET);
  assert.equal(await keychain.read('이름 "따옴표" \\ x', 'someone'), SECRET);
  assert.equal(await keychain.read('이름 "따옴표" \\ x', 'other'), undefined);
});

test('작은 값은 지금 로그인도 표준입력으로 쓴다', async () => {
  const { security, keychain } = setUp();
  await keychain.write('cc-relay', 'uuid', SECRET);
  await keychain.writeLiveLogin('live', 'someone', SECRET);
  assert.ok(security.calls.some(({ input }) => input.includes(HEX)));
  assert.equal(argumentsOf(security).includes(HEX), false);
});

test('명령 한 줄이 4032 바이트면 표준입력, 한 바이트라도 넘으면 지금 로그인만 인자로 쓴다', async () => {
  const overhead = Buffer.byteLength('add-generic-password -U -a "aa" -s "live" -X \n');
  const value = large((4_032 - overhead) / 2);
  const { security, keychain } = setUp();

  await keychain.writeLiveLogin('live', 'aa', value);
  assert.equal(security.calls[0]?.args[0], '-i');
  assert.equal(Buffer.byteLength(security.calls[0]?.input ?? ''), 4_032);

  await keychain.writeLiveLogin('live', 'aaa', value);
  assert.equal(security.calls[2]?.args[0], 'add-generic-password');
  assert.equal(await keychain.read('live', 'aaa'), value);
});

test('보관 항목은 한도를 넘으면 아무 명령도 돌리지 않고 거부한다', async () => {
  const { security, keychain } = setUp();
  await assert.rejects(keychain.write('cc-relay', 'uuid', large(3_000)), KeychainValueTooLarge);
  assert.equal(security.calls.length, 0);
});

test('저장됐다고 답해도 값이 다르면 실패로 본다', async () => {
  const { security, keychain } = setUp();
  security.next = { code: 0, stdout: '' };
  await assert.rejects(keychain.write('cc-relay', 'uuid', SECRET), /확인되지 않았습니다/);
});

test('ASCII 가 아닌 값은 읽을 때 달라지므로 쓰기 전에 거부한다', async () => {
  const { security, keychain } = setUp();
  await assert.rejects(keychain.write('cc-relay', 'uuid', '한글'), KeychainError);
  assert.equal(security.calls.length, 0);
});

test('잠긴 키체인 · 시간 초과는 «없음»이 아니라 오류다', async () => {
  for (const code of [36, 51, undefined]) {
    const { security, keychain } = setUp();
    security.next = { code, stdout: '' };
    await assert.rejects(keychain.read('live', 'someone'), KeychainError);
  }
});

test('실패 이유에 비밀값이 없다', async () => {
  const { security, keychain } = setUp();
  for (const value of [SECRET, large(3_000)]) {
    security.next = { code: undefined, stdout: SECRET };
    await assert.rejects(keychain.writeLiveLogin('live', 'someone', value).then(() => keychain.read('live', 'x')), (error: Error) => {
      const everything = `${error.message} ${error.stack} ${JSON.stringify(error)} ${String(error.cause)}`;
      return !everything.includes('FAKE') && !everything.includes(HEX);
    });
  }
});

test('없는 항목을 지우는 것은 성공이고, 다른 실패는 오류다', async () => {
  const { security, keychain } = setUp();
  await keychain.write('cc-relay', 'uuid', SECRET);
  await keychain.remove('cc-relay', 'uuid');
  await keychain.remove('cc-relay', 'uuid');
  assert.equal(await keychain.read('cc-relay', 'uuid'), undefined);
  security.next = { code: 51, stdout: '' };
  await assert.rejects(keychain.remove('cc-relay', 'uuid'), KeychainError);
});
