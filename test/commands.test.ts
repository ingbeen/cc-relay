import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import { COMMANDS, MENU_COMMAND } from '../src/ui/commands';

interface Contributed {
  readonly command: string;
  readonly title: string;
  readonly category: string;
}

const manifest = JSON.parse(readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8')) as {
  readonly contributes: { readonly commands: readonly Contributed[] };
};

test('명령 팔레트에 올린 명령과 처리하는 명령이 하나도 어긋나지 않는다', () => {
  const { commands } = manifest.contributes;
  assert.deepEqual(commands.map(({ command }) => command).sort(), Object.keys(COMMANDS).sort());
  assert.ok(MENU_COMMAND in COMMANDS);
  for (const { title, category } of commands) assert.deepEqual([category, title.trim() !== ''], ['cc-relay', true]);
});
