import assert from 'node:assert/strict';
import { existsSync, mkdirSync } from 'node:fs';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { Vault, type VaultParts } from '../src/accounts/vault';
import type { RefreshResult } from '../src/anthropic/oauth';
import { ConfigError } from '../src/claude/config';
import { type ClaudeLogin, parseCredential } from '../src/claude/credential';
import { Keychain } from '../src/claude/keychain';
import { StateDir } from '../src/engine/stateDir';
import { FakeSecurity } from '../support/fakeSecurity';
import { fakeLogin, temporaryDir } from '../support/logins';

const OLD = 'FAKE-ACCESS-pro';
const pro = parseCredential(JSON.stringify({ claudeAiOauth: fakeLogin('pro'), trustedDeviceToken: 'FAKE-DEVICE' }));
const successor = { ...pro.login, accessToken: 'FAKE-ACCESS-next', refreshToken: 'FAKE-REFRESH-next' };

function setUp(parts: Partial<VaultParts> = {}): { vault: Vault; security: FakeSecurity; state: StateDir; sent: string[] } {
  const security = new FakeSecurity();
  const state = new StateDir(temporaryDir());
  const sent: string[] = [];
  const refresh = async (login: ClaudeLogin): Promise<RefreshResult> => {
    sent.push(login.refreshToken);
    await sleep(10);
    return { kind: 'refreshed', login: successor };
  };
  const vault = new Vault({
    keychain: new Keychain(security.run),
    state,
    refresh,
    liveAccount: async () => 'uuid-max',
    isLiveLogin: async () => false,
    timing: { waitMs: 3_000, touchMs: 1_000, retryMs: 2 },
    keepRetryMs: [0, 0, 0],
    ...parts,
  });
  return { vault, security, state, sent };
}

const itemOf = ({ items }: FakeSecurity): unknown => JSON.parse(items.get(FakeSecurity.key('cc-relay', 'uuid-pro')) ?? 'null');

test('계정 몫만 보관하고, 공유 몫은 보관하지 않는다', async () => {
  const { vault, security } = setUp();
  await vault.write('uuid-pro', parseCredential(JSON.stringify({ mcpOAuth: { s: 'FAKE-MCP' }, ...pro.fields })));
  assert.deepEqual(itemOf(security), pro.fields);
  assert.deepEqual(await vault.read('uuid-pro'), pro);
  await vault.remove('uuid-pro');
  assert.equal(await vault.read('uuid-pro'), undefined);
});

test('거절된 토큰이면 한 번 갱신해 뒤를 잇는 토큰을 보관한다 — 다른 칸은 그대로', async () => {
  const { vault, security, sent } = setUp();
  await vault.write('uuid-pro', pro);
  const result = await vault.renew('uuid-pro', OLD);
  assert.equal(result.kind === 'renewed' && result.credential.login.accessToken, 'FAKE-ACCESS-next');
  assert.deepEqual(sent, ['FAKE-REFRESH-pro']);
  assert.deepEqual(itemOf(security), { claudeAiOauth: successor, trustedDeviceToken: 'FAKE-DEVICE' });
});

test('여러 창이 같은 토큰을 거절당해도 갱신은 한 번이고, 모두 새 토큰을 받는다', async () => {
  const { vault, sent } = setUp();
  await vault.write('uuid-pro', pro);
  const results = await Promise.all(Array.from({ length: 5 }, () => vault.renew('uuid-pro', OLD)));
  assert.deepEqual(results.map(result => result.kind === 'renewed' && result.credential.login.accessToken), Array(5).fill('FAKE-ACCESS-next'));
  assert.equal(sent.length, 1);
});

test('지금 계정이거나 지금 계정을 모르면 갱신을 보내지 않는다', async () => {
  for (const liveAccount of [async () => 'uuid-pro', async () => Promise.reject(new ConfigError('설정 파일을 읽지 못했습니다'))]) {
    const { vault, security, sent } = setUp({ liveAccount });
    await vault.write('uuid-pro', pro);
    assert.equal((await vault.renew('uuid-pro', OLD)).kind, 'failed');
    assert.deepEqual([sent, itemOf(security)], [[], pro.fields]);
  }
});

test('보관본의 토큰이나 그 계정이 지금 로그인에도 들어 있으면(로그인이 섞임) 갱신을 보내지 않고 /login 을 안내한다', async () => {
  for (const mixed of ['FAKE-REFRESH-pro', 'uuid-pro']) {
    const { vault, security, sent } = setUp({ isLiveLogin: async words => words.includes(mixed) });
    await vault.write('uuid-pro', pro);
    const result = await vault.renew('uuid-pro', OLD);
    assert.match(result.kind === 'failed' ? result.reason : '', /섞였을 수 있어.*\/login/);
    assert.deepEqual([sent, itemOf(security)], [[], pro.fields]);
  }
});

test('서버가 거절하면 다시 로그인할 일이고, 일시 실패면 아니다 — 보관본은 그대로다', async () => {
  const answers: [RefreshResult, string][] = [[{ kind: 'rejected' }, 'needsLogin'], [{ kind: 'failed', reason: '서버에 닿지 못했습니다' }, 'failed']];
  for (const [answer, kind] of answers) {
    const { vault, security } = setUp({ refresh: async () => answer });
    await vault.write('uuid-pro', pro);
    assert.equal((await vault.renew('uuid-pro', OLD)).kind, kind);
    assert.deepEqual(itemOf(security), pro.fields);
  }
});

function failingWrites(count: number): { security: FakeSecurity; keychain: Keychain; tried: () => number } {
  const security = new FakeSecurity();
  let tried = 0;
  const run: FakeSecurity['run'] = async (args, input) => {
    if (args[0] !== '-i' || !input?.includes(Buffer.from('FAKE-ACCESS-next').toString('hex'))) return security.run(args, input);
    tried += 1;
    return tried > count ? security.run(args, input) : { code: 51, stdout: '' };
  };
  return { security, keychain: new Keychain(run), tried: () => tried };
}

test('갱신한 토큰의 보관이 실패하면 세 번까지 다시 한다', async () => {
  const { security, keychain, tried } = failingWrites(3);
  const { vault } = setUp({ keychain });
  await vault.write('uuid-pro', pro);
  assert.equal((await vault.renew('uuid-pro', OLD)).kind, 'renewed');
  assert.deepEqual([tried(), itemOf(security)], [4, { claudeAiOauth: successor, trustedDeviceToken: 'FAKE-DEVICE' }]);
});

test('끝내 보관하지 못하면 다시 로그인할 일로 알리고, 앞의 보관본을 덮지 않는다', async () => {
  const { security, keychain, tried } = failingWrites(99);
  const { vault } = setUp({ keychain });
  await vault.write('uuid-pro', pro);
  const result = await vault.renew('uuid-pro', OLD);
  assert.equal(result.kind, 'needsLogin');
  assert.equal(JSON.stringify(result).includes('FAKE'), false);
  assert.deepEqual([tried(), itemOf(security)], [4, pro.fields]);
});

test('보관본이 없거나 모양이 다르면 다시 로그인할 일이고, 키체인이 잠겼으면 일시 실패다', async () => {
  const { vault, security, sent } = setUp();
  assert.equal((await vault.renew('uuid-pro', OLD)).kind, 'needsLogin');
  security.items.set(FakeSecurity.key('cc-relay', 'uuid-pro'), '{"FAKE":1}');
  assert.equal((await vault.renew('uuid-pro', OLD)).kind, 'needsLogin');
  security.next = { code: 36, stdout: '' };
  assert.equal((await vault.renew('uuid-pro', OLD)).kind, 'failed');
  assert.deepEqual(sent, []);
});

test('여러 계정의 관문을 쥔 채 쓰는 동안 그 계정들은 갱신되지 않고, 끝나면 모두 놓는다', async () => {
  const { vault, security, state, sent } = setUp({ timing: { waitMs: 30, touchMs: 1_000, retryMs: 5 } });
  await vault.write('uuid-pro', pro);
  const gates = ['uuid-max', 'uuid-pro'].map(uuid => state.pathOf(`refresh-${uuid}.lock`));
  const during = await vault.holding(['uuid-max', 'uuid-pro'], async write => {
    await write('uuid-pro', { login: successor, fields: { claudeAiOauth: successor } });
    return [(await vault.renew('uuid-pro', OLD)).kind, ...gates.map(gate => existsSync(gate))];
  });
  assert.deepEqual(during, ['failed', true, true]);
  assert.deepEqual([sent, itemOf(security), gates.map(gate => existsSync(gate))], [[], { claudeAiOauth: successor }, [false, false]]);
});

test('다른 창이 갱신 중이면 기다리다 포기하고 보내지 않는다 — 쓰기도 그 관문을 지난다', async () => {
  const { vault, state, sent } = setUp({ timing: { waitMs: 30, touchMs: 1_000, retryMs: 5 } });
  await vault.write('uuid-pro', pro);
  const gate = state.pathOf('refresh-uuid-pro.lock');
  mkdirSync(gate);
  assert.equal((await vault.renew('uuid-pro', OLD)).kind, 'failed');
  await assert.rejects(vault.write('uuid-pro', pro));
  assert.deepEqual([sent, existsSync(gate)], [[], true]);
});
