import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import { Registry } from '../src/accounts/registry';
import { discardLeftSignIns, type RunInTerminal, signIn, type SignInParts, type SignInResult } from '../src/accounts/signin';
import { Vault } from '../src/accounts/vault';
import { Keychain } from '../src/claude/keychain';
import { serviceForConfigDir, type SignInLaunch } from '../src/claude/paths';
import { StateDir } from '../src/engine/stateDir';
import { FakeSecurity } from '../support/fakeSecurity';
import { fakeAccount, fakeLogin, temporaryDir } from '../support/logins';

const LIVE = FakeSecurity.key('Claude Code-credentials', 'someone');
const QUICK = { waitMs: 100, touchMs: 1_000, retryMs: 5 };

interface World {
  readonly parts: SignInParts;
  readonly security: FakeSecurity;
  readonly state: StateDir;
  readonly registry: Registry;
  readonly launches: SignInLaunch[];
  readonly loginAs: (owner: string, exitCode?: number) => RunInTerminal;
}

function setUp(): World {
  const security = new FakeSecurity();
  security.items.set(LIVE, 'live');
  const keychain = new Keychain(security.run);
  const state = new StateDir(path.join(temporaryDir(), 'cc-relay'));
  const registry = new Registry(state, QUICK);
  const vault = new Vault({
    keychain,
    state,
    refresh: async () => ({ kind: 'rejected' }),
    liveAccount: async () => 'uuid-max',
    isLiveLogin: async () => false,
    timing: QUICK,
  });
  const launches: SignInLaunch[] = [];
  const env = { USER: 'someone', ANTHROPIC_API_KEY: 'FAKE-KEY' };
  const loginAs = (owner: string, exitCode = 0): RunInTerminal => async launch => {
    launches.push(launch);
    assert.ok(existsSync(launch.cwd));
    writeFileSync(path.join(launch.cwd, '.claude.json'), JSON.stringify({ oauthAccount: fakeAccount(owner) }));
    const item = JSON.stringify({ claudeAiOauth: fakeLogin(owner), mcpOAuth: { s: 'FAKE-MCP' } });
    security.items.set(FakeSecurity.key(serviceForConfigDir(launch.env['CLAUDE_CONFIG_DIR'] ?? ''), 'someone'), item);
    return exitCode;
  };
  return { parts: { state, keychain, vault, registry, env, timing: QUICK }, security, state, registry, launches, loginAs };
}

const leftFolders = ({ state }: World): string[] => readdirSync(state.pathOf('signin'));
const itemNames = ({ security }: World): string[] => [...security.items.keys()].map(key => key.replace('\n', ' / ')).sort();

test('로그인이 끝나면 계정 몫만 보관하고 목록에 넣은 뒤, 임시 항목과 폴더를 지운다', async () => {
  const world = setUp();
  assert.deepEqual(await signIn(world.parts, '/ext/claude', world.loginAs('pro')), { kind: 'added', uuid: 'uuid-pro' });
  assert.deepEqual(itemNames(world), ['Claude Code-credentials / someone', 'cc-relay / uuid-pro']);
  assert.equal(world.security.items.get(LIVE), 'live');
  assert.deepEqual(JSON.parse(world.security.items.get(FakeSecurity.key('cc-relay', 'uuid-pro')) ?? ''), { claudeAiOauth: fakeLogin('pro') });
  assert.deepEqual((await world.registry.read()).accounts.map(({ uuid, plan, order }) => [uuid, plan, order]), [['uuid-pro', 'pro', 2]]);
  assert.deepEqual(leftFolders(world), []);
});

test('같은 계정이면 «다시 로그인»이다', async () => {
  const world = setUp();
  await signIn(world.parts, '/ext/claude', world.loginAs('pro'));
  await world.registry.change('uuid-pro', { needsLogin: true });
  assert.deepEqual(await signIn(world.parts, '/ext/claude', world.loginAs('pro')), { kind: 'renewed', uuid: 'uuid-pro' });
  assert.equal((await world.registry.read()).accounts[0]?.needsLogin, false);
});

test('확장에 든 claude 를 셸 없이, 그때마다 새 임시 폴더에서 돌린다', async () => {
  const world = setUp();
  for (const owner of ['a', 'b']) await signIn(world.parts, '/ext/claude', world.loginAs(owner));
  const [first, second] = world.launches;
  assert.deepEqual([first?.file, first?.args], ['/ext/claude', ['auth', 'login']]);
  assert.equal(path.dirname(first?.cwd ?? ''), world.state.pathOf('signin'));
  assert.notEqual(first?.cwd, second?.cwd);
  assert.equal('ANTHROPIC_API_KEY' in (first?.env ?? {}), false);
});

test('터미널을 닫거나 로그인이 실패하면 아무것도 보관하지 않고 치운다', async () => {
  for (const exitCode of [1, undefined]) {
    const world = setUp();
    const run: RunInTerminal = async launch => (await world.loginAs('pro')(launch), exitCode);
    assert.deepEqual(await signIn(world.parts, '/ext/claude', run), { kind: 'cancelled' });
    assert.deepEqual(itemNames(world), ['Claude Code-credentials / someone']);
    assert.deepEqual([leftFolders(world), (await world.registry.read()).accounts], [[], []]);
  }
});

test('끝났다고 해도 계정 정보나 구독 로그인이 없으면 실패이고, 이유에 비밀값이 없다', async () => {
  const cases: RunInTerminal[] = [
    async () => 0,
    async ({ cwd }) => (writeFileSync(path.join(cwd, '.claude.json'), JSON.stringify({ oauthAccount: fakeAccount('pro') })), 0),
    async ({ cwd }) => (writeFileSync(path.join(cwd, '.claude.json'), '{"FAKE'), 0),
    async () => Promise.reject(new Error('FAKE 터미널')),
  ];
  for (const run of cases) {
    const world = setUp();
    const result = await signIn(world.parts, '/ext/claude', run);
    assert.equal(result.kind, 'failed');
    assert.equal(JSON.stringify(result).includes('FAKE'), false);
    assert.deepEqual([leftFolders(world), (await world.registry.read()).accounts], [[], []]);
  }
});

test('로그인은 한 번에 하나다 — 둘째는 터미널을 열지 않는다', async () => {
  const world = setUp();
  let second: SignInResult | undefined;
  const first = await signIn(world.parts, '/ext/claude', async launch => {
    second = await signIn(world.parts, '/ext/claude', world.loginAs('b'));
    return world.loginAs('a')(launch);
  });
  assert.equal(second?.kind === 'failed' && second.reason.includes('다른 로그인이 진행 중'), true);
  assert.deepEqual([first, world.launches.length], [{ kind: 'added', uuid: 'uuid-a' }, 1]);
});

test('상태 폴더의 어느 파일에도 토큰이 없다', async () => {
  const world = setUp();
  await signIn(world.parts, '/ext/claude', world.loginAs('pro'));
  const files = readdirSync(world.state.root).filter(name => name.endsWith('.json'));
  assert.deepEqual(files, ['accounts.json']);
  for (const name of files) assert.doesNotMatch(readFileSync(world.state.pathOf(name), 'utf8'), /FAKE|accessToken|refreshToken/);
});

test('끊겨 남은 폴더는 그 키체인 항목부터 지운다', async () => {
  const world = setUp();
  const left = world.state.pathOf('signin', 'left');
  mkdirSync(left, { recursive: true });
  const item = FakeSecurity.key(serviceForConfigDir(left), 'someone');
  world.security.items.set(item, 'FAKE');

  world.security.next = { code: 36, stdout: '' };
  await discardLeftSignIns(world.parts);
  assert.deepEqual([existsSync(left), world.security.items.has(item)], [true, true]);

  await discardLeftSignIns(world.parts);
  assert.deepEqual([existsSync(left), itemNames(world)], [false, ['Claude Code-credentials / someone']]);
});

test('로그인이 진행 중이면 그 폴더를 치우지 않는다', async () => {
  const world = setUp();
  const result = await signIn(world.parts, '/ext/claude', async launch => {
    await discardLeftSignIns(world.parts);
    return world.loginAs('pro')(launch);
  });
  assert.equal(result.kind, 'added');
});
