import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import { claudePlaces, serviceForConfigDir, signInLaunch } from '../src/claude/paths';
import { temporaryDir } from '../support/logins';

test('설정 폴더를 정하지 않으면 홈의 기본 자리를 쓴다', () => {
  const home = temporaryDir();
  const places = claudePlaces({ USER: 'someone' }, home);
  assert.equal(places.configHome, `${home}/.claude`);
  assert.equal(places.configFile, `${home}/.claude.json`);
  assert.equal(places.credentialService, 'Claude Code-credentials');
  assert.equal(places.credentialAccount, 'someone');
});

test('잠금의 순서와 오래됨 기준은 Claude Code 에서 관찰한 것과 같다', () => {
  const home = temporaryDir();
  assert.deepEqual(claudePlaces({}, home).locksInOrder, [
    { dir: `${home}/.claude/.oauth_refresh.lock`, staleMs: 60_000 },
    { dir: `${home}/.claude.lock`, staleMs: 60_000 },
    { dir: `${home}/.claude/.storage-write.lock`, staleMs: 10_000 },
    { dir: `${home}/.claude.json.lock`, staleMs: 10_000 },
  ]);
});

test('설정 폴더를 정하면 파일 · 잠금 · 키체인 이름이 그 폴더를 따른다', () => {
  const configDir = temporaryDir();
  const places = claudePlaces({ CLAUDE_CONFIG_DIR: configDir }, '/nowhere');
  assert.equal(places.configFile, `${configDir}/.claude.json`);
  assert.equal(places.locksInOrder[1]?.dir, `${configDir}.lock`);
  assert.equal(places.credentialService, serviceForConfigDir(configDir));
});

test('설정 폴더를 바꾸는 변수는 받은 글자 그대로 남기고, 비어 있으면 없는 것으로 본다', () => {
  const home = temporaryDir();
  const configDirOf = (value?: string): string | undefined => claudePlaces({ CLAUDE_CONFIG_DIR: value }, home).configDir;
  assert.deepEqual([configDirOf('/live/'), configDirOf(''), configDirOf()], ['/live/', undefined, undefined]);
});

test('키체인 이름의 꼬리는 폴더 글자의 sha256 앞 8자다', () => {
  assert.equal(serviceForConfigDir('abc'), 'Claude Code-credentials-ba7816bf');
  assert.equal(serviceForConfigDir('/e\u0301'), serviceForConfigDir('/\u00e9'));
});

test('옛 설정 파일에 내용이 있으면 Claude Code 처럼 그것을 고른다', () => {
  const home = temporaryDir();
  mkdirSync(path.join(home, '.claude'));
  writeFileSync(path.join(home, '.claude', '.config.json'), '{}');
  assert.equal(claudePlaces({}, home).configFile, `${home}/.claude/.config.json`);
});

test('비어 있는 옛 설정 파일은 지금 파일이 있으면 고르지 않는다', () => {
  const home = temporaryDir();
  mkdirSync(path.join(home, '.claude'));
  writeFileSync(path.join(home, '.claude', '.config.json'), '');
  writeFileSync(path.join(home, '.claude.json'), '{}');
  assert.equal(claudePlaces({}, home).configFile, `${home}/.claude.json`);
});

test('계정 추가는 임시 폴더만 쓰고, 다른 로그인으로 새는 환경 변수를 뺀다', () => {
  const overrides = [
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_AUTH_TOKEN',
    'CLAUDE_CODE_OAUTH_TOKEN',
    'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR',
    'CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR',
    'CLAUDE_SECURESTORAGE_CONFIG_DIR',
    'CLAUDE_CODE_OAUTH_REFRESH_TOKEN',
    'CLAUDE_CODE_OAUTH_SCOPES',
  ];
  const env = { PATH: '/bin', BROWSER: 'open', CLAUDE_CONFIG_DIR: '/live', ...Object.fromEntries(overrides.map(name => [name, 'FAKE'])) };
  assert.deepEqual(signInLaunch('/ext/claude', '/scratch dir', env), {
    file: '/ext/claude',
    args: ['auth', 'login'],
    cwd: '/scratch dir',
    env: { PATH: '/bin', BROWSER: 'true', CLAUDE_CONFIG_DIR: '/scratch dir', ANTHROPIC_CONFIG_DIR: '/scratch dir/anthropic' },
  });
});
