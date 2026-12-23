import childProcess = require('node:child_process');
import fs = require('node:fs');
import os = require('node:os');
import path = require('node:path');
import { fileURLToPath } from 'node:url';

type AnyFunction = (...args: unknown[]) => unknown;

const realHome = os.userInfo().homedir;
const claudePrefix = path.join(realHome, '.claude');
const stateDir = path.join(realHome, 'Library', 'Application Support', 'cc-relay');
const violations: string[] = [];

const SHELLS = new Set(['sh', 'bash', 'zsh']);
const SECURITY_IN_SHELL = /(^|[\s/;&|(])security($|\s)/;

function refuse(what: string): never {
  const message = `시험 가드: ${what} — 시험은 가짜를 주입해 돌립니다`;
  violations.push(message);
  throw new Error(message);
}

function asPath(value: unknown): string | undefined {
  if (typeof value === 'string') return path.resolve(value);
  if (Buffer.isBuffer(value)) return path.resolve(value.toString());
  if (value instanceof URL && value.protocol === 'file:') return path.resolve(fileURLToPath(value));
  return undefined;
}

function isRealPlace(file: string): boolean {
  return file.startsWith(claudePrefix) || file === stateDir || file.startsWith(stateDir + path.sep);
}

function checkPaths(args: unknown[]): void {
  for (const value of args.slice(0, 2)) {
    const file = asPath(value);
    if (file !== undefined && isRealPlace(file)) refuse('실제 Claude 설정이나 상태 폴더에 닿았습니다');
  }
}

function checkCommand(args: unknown[]): void {
  const command = String(args[0]);
  const words = Array.isArray(args[1]) ? args[1].map(String) : [];
  const shellTexts = SHELLS.has(path.basename(command)) ? words : [];
  if ([command, ...shellTexts].some(text => SECURITY_IN_SHELL.test(text)) || words.includes('/usr/bin/security')) {
    refuse('실제 키체인 명령(security)을 실행하려 했습니다');
  }
}

function wrapAll(target: object, check: (args: unknown[]) => void): void {
  const members = target as Record<string, unknown>;
  for (const name of Object.keys(members)) {
    const original = members[name];
    if (typeof original !== 'function' || /^[A-Z]/.test(name)) continue;
    const wrapped = function (this: unknown, ...args: unknown[]): unknown {
      check(args);
      return (original as AnyFunction).apply(this, args);
    };
    members[name] = Object.assign(wrapped, original);
  }
}

const testHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-relay-test-home-'));
const removeTestHome = fs.rmSync.bind(fs, testHome, { recursive: true, force: true });
process.env['HOME'] = testHome;

wrapAll(fs, checkPaths);
wrapAll(fs.promises, checkPaths);
wrapAll(childProcess, checkCommand);

process.on('exit', () => {
  removeTestHome();
  if (violations.length === 0) return;
  process.exitCode = 1;
  process.stderr.write(`${violations.join('\n')}\n`);
});
