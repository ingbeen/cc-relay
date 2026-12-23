import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  accountPart,
  CredentialFormatError,
  mentionsLogin,
  parseCredential,
  serializeCredential,
  UnknownCredentialKey,
  withAccountOf,
  withLogin,
} from '../src/claude/credential';
import { fakeLogin } from '../support/logins';

const max = fakeLogin('max');
const pro = fakeLogin('pro');
const mcp = { server: { token: 'FAKE-MCP' } };

const merged = (live: Record<string, unknown>, next: Record<string, unknown>): unknown =>
  JSON.parse(withAccountOf(parseCredential(JSON.stringify(live)), parseCredential(JSON.stringify(next))));

test('계정 몫은 들어오는 계정, 공유 몫은 지금 것이 된다', () => {
  assert.deepEqual(merged({ mcpOAuth: mcp, claudeAiOauth: max }, { claudeAiOauth: pro }), {
    mcpOAuth: mcp,
    claudeAiOauth: pro,
  });
});

test('양쪽에 다 있는 공유 몫은 지금 것이 이긴다', () => {
  const older = { server: { token: 'FAKE-OLD' } };
  assert.deepEqual(merged({ claudeAiOauth: max, mcpOAuth: mcp }, { claudeAiOauth: pro, mcpOAuth: older }), {
    claudeAiOauth: pro,
    mcpOAuth: mcp,
  });
});

test('지금 없는 공유 몫을 보관본에서 되살리지 않는다', () => {
  assert.deepEqual(merged({ claudeAiOauth: max }, { claudeAiOauth: pro, mcpOAuth: mcp, pluginSecrets: {} }), {
    claudeAiOauth: pro,
  });
});

test('기기 토큰은 계정을 따라간다 — 앞 계정의 것이 남지 않는다', () => {
  assert.deepEqual(merged({ claudeAiOauth: max, trustedDeviceToken: 'FAKE-A' }, { claudeAiOauth: pro }), {
    claudeAiOauth: pro,
  });
  assert.deepEqual(merged({ claudeAiOauth: max }, { claudeAiOauth: pro, trustedDeviceToken: 'FAKE-B' }), {
    claudeAiOauth: pro,
    trustedDeviceToken: 'FAKE-B',
  });
});

test('아는 모양의 넘침 포인터는 지금 것을 따른다', () => {
  const pointer = { slot: 'a', key: 'k' };
  assert.deepEqual(merged({ claudeAiOauth: max, keychainOverflow: pointer }, { claudeAiOauth: pro }), {
    claudeAiOauth: pro,
    keychainOverflow: pointer,
  });
});

test('갔다 오면 글자까지 원래와 같다', () => {
  const original = JSON.stringify({ mcpOAuth: mcp, claudeAiOauth: max, trustedDeviceToken: 'FAKE-A' });
  const first = parseCredential(original);
  const kept = parseCredential(serializeCredential(accountPart(first)));
  const away = withAccountOf(first, parseCredential(JSON.stringify({ claudeAiOauth: pro, trustedDeviceToken: 'FAKE-B' })));
  assert.equal(withAccountOf(parseCredential(away), kept), original);
});

test('보관할 몫에는 계정 몫만 있다', () => {
  const credential = parseCredential(JSON.stringify({ mcpOAuth: mcp, claudeAiOauth: max, trustedDeviceToken: 'FAKE-A' }));
  assert.deepEqual(accountPart(credential), { claudeAiOauth: max, trustedDeviceToken: 'FAKE-A' });
});

test('쓰는 글자는 모두 ASCII 이고 읽으면 같은 값이다', () => {
  const fields = { claudeAiOauth: { ...max, name: '한글 é \u{20bb7} \u007f' } };
  const text = serializeCredential(fields);
  assert.match(text, /^[\x20-\x7e]+$/);
  assert.deepEqual(JSON.parse(text), fields);
});

test('모르는 최상위 키가 있으면 키 이름만 밝히고 거부한다', () => {
  assert.throws(
    () => parseCredential(JSON.stringify({ claudeAiOauth: max, newThing: 'FAKE-NEW' })),
    (error: Error) => error instanceof UnknownCredentialKey && error.message.includes('newThing') && !error.message.includes('FAKE'),
  );
});

const broken: Record<string, string> = {
  'JSON 이 아님': 'FAKE-ACCESS 7b22',
  '객체가 아님': '["FAKE"]',
  'claudeAiOauth 가 없음': JSON.stringify({ mcpOAuth: mcp }),
  'refreshToken 이 빔': JSON.stringify({ claudeAiOauth: { ...max, refreshToken: '' } }),
  'expiresAt 이 글자': JSON.stringify({ claudeAiOauth: { ...max, expiresAt: '1' } }),
  'scopes 가 배열이 아님': JSON.stringify({ claudeAiOauth: { ...max, scopes: 'user' } }),
  '넘침 포인터에 모르는 키': JSON.stringify({ claudeAiOauth: max, keychainOverflow: { slot: 'a', key: 'k', more: 1 } }),
  '넘침 포인터가 객체가 아님': JSON.stringify({ claudeAiOauth: max, keychainOverflow: 'FAKE' }),
};

for (const [name, raw] of Object.entries(broken)) {
  test(`모양이 다르면 값을 밝히지 않고 거부한다 — ${name}`, () => {
    assert.throws(
      () => parseCredential(raw),
      (error: Error) => error instanceof CredentialFormatError && !`${error.stack} ${String(error.cause)}`.includes('FAKE'),
    );
  });
}

test('로그인만 바꾸면 나머지 칸은 그대로다', () => {
  const before = parseCredential(JSON.stringify({ claudeAiOauth: max, trustedDeviceToken: 'FAKE-A' }));
  const after = withLogin(before, { ...before.login, accessToken: 'FAKE-NEXT' });
  assert.equal(after.login.accessToken, 'FAKE-NEXT');
  assert.deepEqual(after.fields, { claudeAiOauth: { ...max, accessToken: 'FAKE-NEXT' }, trustedDeviceToken: 'FAKE-A' });
});

test('로그인 칸이나 토큰이 든 글을 알아보고, 키 이름만 말하는 글은 지나친다', () => {
  for (const key of ['claudeAiOauth', 'trustedDeviceToken', 'mcpOAuth', 'pluginSecrets', 'accessToken', 'refreshToken']) {
    const text = JSON.stringify({ [key]: 'x' });
    assert.deepEqual([mentionsLogin(text), mentionsLogin(JSON.stringify({ text }))], [true, true], key);
  }
  assert.equal(mentionsLogin('{"note": "sk-ant-FAKE"}'), true);
  assert.equal(mentionsLogin(JSON.stringify({ reason: 'claudeAiOauth 의 모양이 다릅니다: refreshToken', at: 1 })), false);
});
