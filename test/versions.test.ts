import assert from 'node:assert/strict';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import { extensionBinary, missingTexts, siblingBinary, terminalBinary, versionsToCheck } from '../src/claude/versions';
import { temporaryDir } from '../support/logins';

test('쓰는 판 중 점검을 통과한 적 없는 것만 고른다', () => {
  assert.deepEqual(versionsToCheck(['2.1.354', '2.1.347', '2.1.354'], ['2.1.347', '2.1.353']), ['2.1.354']);
  assert.deepEqual(versionsToCheck(['2.1.347'], ['2.1.347']), []);
});

test('터미널의 판은 링크가 가리키는 파일 이름이다', async () => {
  const dir = temporaryDir();
  writeFileSync(path.join(dir, '2.1.347'), '');
  symlinkSync('2.1.347', path.join(dir, 'claude'));
  assert.equal((await terminalBinary(path.join(dir, 'claude')))?.version, '2.1.347');
});

test('터미널에 설치돼 있지 않거나 이름이 판이 아니면 없는 것으로 본다', async () => {
  const dir = temporaryDir();
  mkdirSync(path.join(dir, 'bin'));
  writeFileSync(path.join(dir, 'bin', 'claude'), '');
  assert.equal(await terminalBinary(path.join(dir, 'none')), undefined);
  assert.equal(await terminalBinary(path.join(dir, 'bin', 'claude')), undefined);
});

test('확장의 실행 파일은 확장 폴더 안에 있다', () => {
  assert.deepEqual(extensionBinary('/ext', '2.1.354'), { version: '2.1.354', file: '/ext/resources/native-binary/claude' });
});

test('읽는 조각의 경계에 걸친 글자도 찾는다', async () => {
  const file = path.join(temporaryDir(), 'binary');
  const chunk = 4 * 1024 * 1024;
  for (let before = 0; before <= 6; before += 1) {
    const bytes = Buffer.alloc(chunk + 100, 0x2e);
    bytes.write('needle', chunk - before);
    writeFileSync(file, bytes);
    assert.deepEqual(await missingTexts(file, ['needle', 'absent']), ['absent'], `경계 앞 ${before}바이트`);
  }
});

test('다른 창이 실은 판의 실행 파일은 옆 확장 폴더에 있다 — 폴더 이름에 판이 없으면 모른다', () => {
  const ours = extensionBinary('/ext/anthropic.claude-code-2.1.355-darwin-arm64', '2.1.355');
  assert.deepEqual(siblingBinary(ours, '2.1.357'), extensionBinary('/ext/anthropic.claude-code-2.1.357-darwin-arm64', '2.1.357'));
  assert.equal(siblingBinary(ours, '2.1.355'), undefined);
  assert.equal(siblingBinary(extensionBinary('/ext/claude', '2.1.355'), '2.1.357'), undefined);
});
