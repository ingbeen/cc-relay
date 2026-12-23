import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import { accountWatcher, atomicReplacer, ConfigError, type FileReplacer, readOauthAccount, writeOauthAccount } from '../src/claude/config';
import { fakeAccount, temporaryDir } from '../support/logins';

const max = fakeAccount('max');
const pro = fakeAccount('pro');
const contents = {
  first: 1,
  ratio: 1.5,
  한글: '값 "따옴표" }{',
  oauthAccount: max,
  last: { oauthAccount: 'decoy' },
};

function configFile(text: string): string {
  const file = path.join(temporaryDir(), '.claude.json');
  writeFileSync(file, text);
  chmodSync(file, 0o600);
  return file;
}

const shapes: Record<string, string> = {
  '들여쓰기 두 칸': JSON.stringify(contents, null, 2),
  '들여쓰기 탭 · 끝 줄바꿈': `${JSON.stringify(contents, null, '\t')}\n`,
  '한 줄': JSON.stringify(contents),
};

for (const [name, text] of Object.entries(shapes)) {
  test(`oauthAccount 만 바뀌고 갔다 오면 글자까지 같다 — ${name}`, async () => {
    const file = configFile(text);
    await writeOauthAccount(file, pro);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { ...contents, oauthAccount: pro });
    assert.deepEqual(await readOauthAccount(file), pro);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    await writeOauthAccount(file, max);
    assert.equal(readFileSync(file, 'utf8'), text);
    assert.deepEqual(readdirSync(path.dirname(file)), ['.claude.json']);
  });
}

test('쓰다 실패하면 원래 파일이 그대로다', async () => {
  const text = JSON.stringify(contents, null, 2);
  const file = configFile(text);
  const failing: FileReplacer = { replace: async () => Promise.reject(new Error(text)) };
  await assert.rejects(writeOauthAccount(file, pro, failing), (error: Error) => error instanceof ConfigError && !error.message.includes('uuid'));
  assert.equal(readFileSync(file, 'utf8'), text);
});

test('파일이 바뀐 때만 다시 읽어 계정을 알리고, 못 읽는 동안에는 마지막으로 안 계정을 낸다', async () => {
  const file = configFile(JSON.stringify(contents));
  const current = accountWatcher(file);
  assert.equal(await current(), 'uuid-max');
  await writeOauthAccount(file, pro);
  assert.equal(await current(), 'uuid-pro');
  writeFileSync(file, '{ 쓰는 중');
  assert.equal(await current(), 'uuid-pro');
  writeFileSync(file, JSON.stringify(contents));
  assert.equal(await current(), 'uuid-max');
  assert.equal(await accountWatcher(path.join(temporaryDir(), 'none.json'))(), undefined);
});

test('이름 바꾸기가 실패하면 임시 파일을 남기지 않는다', async () => {
  const dir = temporaryDir();
  mkdirSync(path.join(dir, 'target', 'full'), { recursive: true });
  await assert.rejects(atomicReplacer.replace(path.join(dir, 'target'), '글', 0o600));
  assert.deepEqual(readdirSync(dir), ['target']);
});

test('썼다고 하지만 바뀌지 않았으면 실패로 본다', async () => {
  const file = configFile(JSON.stringify(contents));
  await assert.rejects(writeOauthAccount(file, pro, { replace: async () => undefined }), /확인되지 않았습니다/);
});

test('심볼릭 링크 · 없는 파일 · 다른 모양이면 내용을 밝히지 않고 거부한다', async () => {
  const real = configFile(JSON.stringify(contents));
  const link = path.join(temporaryDir(), 'link.json');
  symlinkSync(real, link);
  const files = [
    link,
    path.join(temporaryDir(), 'none.json'),
    configFile('FAKE { 깨진'),
    configFile('null'),
    configFile(JSON.stringify({ secret: 'FAKE' })),
    configFile(JSON.stringify({ oauthAccount: { accountUuid: 'FAKE' } })),
  ];
  for (const file of files) {
    await assert.rejects(writeOauthAccount(file, pro), (error: Error) => error instanceof ConfigError && !String(error.stack).includes('FAKE'));
  }
});
