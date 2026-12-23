import { execFile } from 'node:child_process';
import * as os from 'node:os';
import * as vscode from 'vscode';
import { discardLeftSignIns, type RunInTerminal, signIn, type SignInParts, type SignInResult } from './accounts/signin';
import type { AnthropicApi } from './anthropic/oauth';
import { Keychain } from './claude/keychain';
import { CLAUDE_EXTENSION, claudePlaces, terminalLink } from './claude/paths';
import { type ClaudeBinary, extensionBinary, terminalBinary } from './claude/versions';
import { Engine } from './engine/engine';
import type { Snapshot } from './engine/engineState';
import { StateDir, stateRoot } from './engine/stateDir';
import { COMMANDS, MENU_COMMAND } from './ui/commands';
import { Menu, type MenuItem, type Screen } from './ui/menu';
import { alerter, type Concern, plain, type Remedy, type Tone } from './ui/notify';
import { barView } from './ui/statusBar';

const REDRAW_MS = 2_000;
const BACKGROUNDS: Readonly<Record<Tone, string | undefined>> = {
  plain: undefined,
  yellow: 'statusBarItem.warningBackground',
  red: 'statusBarItem.errorBackground',
};
const REMEDY_LABELS: Readonly<Record<Remedy['kind'], string>> = {
  recheck: '다시 점검',
  refresh: '지금 새로고침',
  add: '계정 추가',
  login: '다시 로그인',
};
const SIGN_IN_GUIDE = [
  'cc-relay 계정 로그인 — 지금 쓰는 계정은 바뀌지 않습니다.',
  '아래에 나오는 링크를 추가할 계정의 브라우저 창에서 여세요(다른 계정이면 개인 정보 보호 창).',
  '받은 코드를 여기에 붙여 넣으면 끝납니다. 그만두려면 이 터미널을 닫으세요.',
  '',
].join('\r\n');

let stopEngine: (() => Promise<void>) | undefined;

const screen: Screen = {
  pick: async (title, placeHolder, items) => {
    const shown = items.map(({ run, ...item }): MenuItem & vscode.QuickPickItem => ({
      ...item,
      run,
      kind: run === undefined ? vscode.QuickPickItemKind.Separator : vscode.QuickPickItemKind.Default,
    }));
    return vscode.window.showQuickPick(shown, { title, placeHolder });
  },
  type: async (title, prompt, value, problemOf) =>
    vscode.window.showInputBox({ title, prompt, value, validateInput: problemOf, ignoreFocusOut: true }),
  confirm: async (question, detail, yes) => (await vscode.window.showWarningMessage(question, { modal: true, detail }, yes)) === yes,
  warn: message => void vscode.window.showWarningMessage(`cc-relay: ${message}`),
  busy: async (title, work) => vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title }, work),
};

const runInTerminal: RunInTerminal = ({ file, args, cwd, env }) =>
  new Promise(resolve => {
    const terminal = vscode.window.createTerminal({
      name: 'cc-relay 로그인',
      shellPath: file,
      shellArgs: [...args],
      cwd,
      env,
      strictEnv: true,
      isTransient: true,
      message: SIGN_IN_GUIDE,
    });
    const watcher = vscode.window.onDidCloseTerminal(closed => {
      if (closed !== terminal) return;
      watcher.dispose();
      resolve(closed.exitStatus?.code);
    });
    terminal.show();
  });

function claudeInExtension(): ClaudeBinary | undefined {
  const extension = vscode.extensions.getExtension(CLAUDE_EXTENSION);
  return extension === undefined ? undefined : extensionBinary(extension.extensionPath, String(extension.packageJSON.version));
}

function notifyMac(title: string, message: string): void {
  const script = ['on run argv', 'display notification (item 2 of argv) with title "cc-relay" subtitle (item 1 of argv)', 'end run'];
  execFile('/usr/bin/osascript', [...script.flatMap(line => ['-e', line]), title, message], () => undefined);
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const home = os.homedir();
  const log = vscode.window.createOutputChannel('cc-relay', { log: true });
  const state = new StateDir(stateRoot(home));
  const keychain = new Keychain();
  const api: AnthropicApi = { fetch, userAgent: `cc-relay/${String(context.extension.packageJSON.version)}` };

  const showAlert = (concern: Concern): void => {
    const detail = plain(concern.detail);
    const [more, fix] = ['자세히', REMEDY_LABELS[concern.remedy.kind]];
    notifyMac(concern.title, detail);
    void vscode.window.showWarningMessage(`cc-relay: ${concern.title} — ${detail}`, more, fix).then(picked => {
      if (picked === more) return menu.open();
      return picked === fix ? menu.remedy(concern.remedy) : undefined;
    });
  };

  const engine = new Engine({
    state,
    keychain,
    api,
    places: claudePlaces(process.env, home),
    extensionBinary: claudeInExtension,
    terminalBinary: () => terminalBinary(terminalLink(home)),
    announcer: alerter(showAlert),
  });
  const signInParts: SignInParts = { state, keychain, vault: engine.vault, registry: engine.registry, env: process.env };
  const signInHere = async (): Promise<SignInResult> => {
    const binary = claudeInExtension();
    if (binary === undefined) return { kind: 'failed', reason: 'Claude Code 확장을 찾지 못했습니다 — 설치하거나 켠 뒤 다시 하세요' };
    return signIn(signInParts, binary.file, runInTerminal);
  };
  const menu = new Menu({ engine, screen, signIn: signInHere });

  const bar = vscode.window.createStatusBarItem('cc-relay.account', vscode.StatusBarAlignment.Right, 100);
  bar.name = 'cc-relay 계정';
  bar.command = MENU_COMMAND;
  let drawn: string | undefined;
  const redraw = async (): Promise<void> => {
    const snapshot: Snapshot | undefined = await engine.look().catch(() => undefined);
    const { text, tone } = barView(snapshot, Date.now());
    const drawing = `${tone} ${text}`;
    if (drawing === drawn) return;
    drawn = drawing;
    const background = BACKGROUNDS[tone];
    bar.text = text;
    bar.backgroundColor = background === undefined ? undefined : new vscode.ThemeColor(background);
  };
  const redrawing = setInterval(() => void redraw(), REDRAW_MS);
  context.subscriptions.push(log, bar, { dispose: () => clearInterval(redrawing) });
  for (const [id, run] of Object.entries(COMMANDS)) {
    context.subscriptions.push(vscode.commands.registerCommand(id, () => run(menu)));
  }
  await redraw();
  bar.show();

  const report = (reason: string): void => log.error(reason);
  if (await engine.lead()) await discardLeftSignIns(signInParts).catch(() => report('끊겨 남은 로그인 폴더를 치우지 못했습니다'));
  stopEngine = await engine.start(report);
}

export async function deactivate(): Promise<void> {
  await stopEngine?.();
}
