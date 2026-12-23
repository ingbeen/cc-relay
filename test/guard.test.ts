import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';

const guard = path.join(__dirname, '..', 'support', 'guard.js');

function runGuarded(code: string): { status: number | null; stderr: string } {
  const { status, stderr } = spawnSync(process.execPath, ['--require', guard, '-e', code], { encoding: 'utf8' });
  return { status, stderr };
}

test('시험의 홈은 임시 폴더다', () => {
  assert.notEqual(os.homedir(), os.userInfo().homedir);
  assert.ok(fs.existsSync(os.homedir()));
});

test('무해한 코드는 가드를 실은 채 그대로 끝난다', () => {
  const result = runGuarded(`require('node:child_process').execFileSync('/bin/echo', ['ok']); require('node:fs').readdirSync(require('node:os').homedir())`);
  assert.deepEqual(result, { status: 0, stderr: '' });
});

const forbidden: Record<string, string> = {
  '키체인 명령을 바로 실행': `require('node:child_process').execFileSync('/usr/bin/security', ['help'])`,
  '키체인 명령을 셸로 실행': `require('node:child_process').execSync('true; security help')`,
  '키체인 명령을 셸 인자로 실행': `require('node:child_process').spawnSync('/bin/sh', ['-c', 'security help'])`,
  '실제 .claude.json 읽기': `require('node:fs').readFileSync(require('node:os').userInfo().homedir + '/.claude.json')`,
  '실제 .claude.json 을 약속으로 읽기': `require('node:fs/promises').readFile(require('node:os').userInfo().homedir + '/.claude.json')`,
  '실제 Claude 잠금 만들기': `require('node:fs').mkdirSync(require('node:os').userInfo().homedir + '/.claude.lock/guard-test')`,
  '실제 상태 폴더 보기': `require('node:fs').readdirSync(require('node:os').userInfo().homedir + '/Library/Application Support/cc-relay')`,
  '임시 파일을 실제 자리로 옮기기': `require('node:fs').renameSync('/nonexistent', require('node:os').userInfo().homedir + '/.claude.json/guard-test')`,
};

for (const [name, code] of Object.entries(forbidden)) {
  test(`막는다 — ${name}`, () => {
    const result = runGuarded(code);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /시험 가드/);
  });

  test(`오류를 삼켜도 실패로 끝난다 — ${name}`, () => {
    const result = runGuarded(`(async () => { try { await (${code}) } catch {} })()`);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /시험 가드/);
  });
}
