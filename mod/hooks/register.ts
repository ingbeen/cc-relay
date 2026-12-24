import type { EngineInterface, Register } from 'claude-code';
import type { Kept } from '../types';
import {
  type EngineView,
  handoffAsk,
  isDocPath,
  isManagedLogin,
  isOverThreshold,
  nextMove,
  nextPrompt,
  readView,
  reportFile,
  requestFile,
  STATE_FOLDER,
  swapLine,
  type TabReport,
  type TabRequest,
} from './exchange';

const TOOL = 'mcp__cc-relay__handoff';
const TOOL_GUIDE = [
  '맥락이 인계 기준에 닿았을 때 같은 탭에서 이어 가도록 넘김 표지를 남긴다.',
  '턴이 끝나면 /clear 를 돌린 뒤, 인계 문서를 읽고 다음 단계를 진행하라는 프롬프트를 사용자 이름으로 보낸다.',
  '품질 검증과 인계 문서 갱신을 마쳤고, 다음 단계의 시작 위치가 이 세션과 같고, 돌고 있는 서브에이전트나 결과를 기다리는 백그라운드 작업이 없고, 이 세션에서 사용자에게 물을 것도 묻거나 안내한 것에 사용자의 답 · 확인 · 실행을 기다리는 것도 없을 때만(다음 단계의 실행 승인은 새 대화가 받으므로 들지 않는다), 턴의 마지막 동작으로 부른다.',
  '물을 것이 있으면 부르지 말고 묻는다. 맥락이 인계 기준 아래면 거절된다.',
].join(' ');
const KEPT = { plugin: 'cc-relay', key: 'kept' } as const;
const ASKED = { plugin: 'cc-relay', key: 'isHandoffAsked' } as const;
const FRESH: Kept = { isRelayed: false };
const PEOPLE = new Set(['composer', 'bridge', 'sdk', 'unclassified']);
const CONTINUE = '계속';
const RELAYED_FULL =
  '인계 기준이 새 세션의 시작 맥락보다 낮습니다 — 이 대화는 자동으로 넘기지 않습니다. 메뉴의 «맥락 인계 기준»을 올리세요';
const CHECK_MS = 5_000;
const MOST_UNSEEN_CHECKS = 120;
const AFTER_HOOKS_MS = 50;

interface Step {
  readonly startedAt: number;
}

let root: string | undefined;
let version = '';
let hasOwnToken = false;
let configDir: string | undefined;
let view: EngineView | undefined;
let viewAt: number | undefined;
let seenSwapAt: number | undefined;
let kept = FRESH;
let turnId: string | undefined;
let mainStepAt: number | undefined;
let answeredStepAt: number | undefined;
let markedDoc: string | undefined;
let hasRequestedSwap = false;
let hasUnreadWords = false;
let unseenChecks = 0;
let isWriteFailureShown = false;
let writing: Promise<void> = Promise.resolve();
const unanswered = new Set<Step>();

async function keep($: EngineInterface, change: Partial<Kept>): Promise<void> {
  kept = { ...kept, ...change };
  await $.state.set(KEPT, kept);
}

async function noteAsked($: EngineInterface, isAsked: boolean): Promise<void> {
  await $.state.set(ASKED, isAsked, { lasts: 'transcript' });
}

function inTurn($: EngineInterface, work: () => Promise<void>): Promise<void> {
  writing = writing.then(work).catch(() => {
    if (isWriteFailureShown) return;
    isWriteFailureShown = true;
    $.ui.log('상태 폴더에 쓰지 못했습니다 — 이 탭은 자동 교체를 요청하지 못합니다. cc-relay 확장이 켜져 있는지 확인하세요');
  });
  return writing;
}

function writeJson($: EngineInterface, name: string, value: TabReport | TabRequest): Promise<void> {
  const file = `${root}/${name}`;
  return inTurn($, async () => {
    await $.fs.write(`${file}.tmp`, JSON.stringify(value));
    await $.fs.rename(`${file}.tmp`, file);
  });
}

function removeRequest($: EngineInterface, sessionId: string): Promise<void> {
  return inTurn($, async () => {
    const file = `${root}/${requestFile(sessionId)}`;
    if (await $.fs.exists(file)) await $.fs.remove(file);
  });
}

async function look($: EngineInterface): Promise<EngineView | undefined> {
  if (root === undefined) return undefined;
  const file = `${root}/state.json`;
  try {
    const { mtimeMs } = await $.fs.stat(file);
    if (mtimeMs !== viewAt) {
      view = readView(await $.fs.read(file));
      viewAt = mtimeMs;
    }
  } catch {
    view = undefined;
    viewAt = undefined;
  }
  return view;
}

function hasOtherLogin(engine: EngineView): boolean {
  return hasOwnToken || !isManagedLogin(engine, configDir);
}

function reportedStepAt(): number | undefined {
  const starts = [...unanswered].map(({ startedAt }) => startedAt);
  if (answeredStepAt !== undefined) starts.push(answeredStepAt);
  return starts.length === 0 ? undefined : Math.min(...starts);
}

async function waitForLimit($: EngineInterface): Promise<void> {
  const engine = await look($);
  if (engine === undefined || hasOtherLogin(engine)) return;
  const sessionId = await $.session.id();
  const stepStartedAt = mainStepAt ?? (await $.clock.now());
  const { rateLimits } = await $.session.usage();
  const waiting = { stepStartedAt, rateLimits };
  unseenChecks = 0;
  const keeping = keep($, { waiting, hasLeftRequest: false });
  await writeJson($, requestFile(sessionId), { reason: 'limit', ...waiting });
  await keeping;
}

async function stopWaiting($: EngineInterface, sessionId: string): Promise<void> {
  if (kept.waiting === undefined && kept.hasLeftRequest !== true) return;
  const keeping = keep($, { waiting: undefined, hasLeftRequest: false });
  await removeRequest($, sessionId);
  await keeping;
}

async function followAnswer($: EngineInterface): Promise<void> {
  if (kept.waiting === undefined) return;
  const sessionId = await $.session.id();
  const now = await $.clock.now();
  const { waiting } = kept;
  if (waiting === undefined) return;
  const move = view === undefined ? 'unseen' : nextMove(sessionId, waiting.stepStartedAt, view, now);
  unseenChecks = move === 'unseen' ? unseenChecks + 1 : 0;
  if (unseenChecks >= MOST_UNSEEN_CHECKS) return stopWaiting($, sessionId);
  if (move === 'unseen') await writeJson($, requestFile(sessionId), { reason: 'limit', ...waiting });
  if (move !== 'send' && move !== 'stop') return;
  await keep($, { waiting: undefined, hasLeftRequest: move === 'stop' });
  if (move === 'stop' || (await submit($, { text: CONTINUE }))) return;
  $.ui.log(`자동으로 보내지 못했습니다 — 직접 보내세요: ${CONTINUE}`);
}

function submit($: EngineInterface, prompt: { text: string; asUser?: true }): Promise<boolean> {
  return $.prompt.submit(prompt).then(({ drop }) => drop === undefined, () => false);
}

function noteSwap($: EngineInterface): void {
  if (view === undefined || hasOtherLogin(view)) return;
  const { lastSwap } = view;
  const isKnown = seenSwapAt === undefined || lastSwap === undefined || lastSwap.at === seenSwapAt;
  seenSwapAt = lastSwap?.at ?? 0;
  if (isKnown || lastSwap === undefined) return;
  if (turnId !== undefined || kept.waiting !== undefined || hasRequestedSwap) $.ui.log(swapLine(lastSwap));
  hasRequestedSwap = false;
}

async function check($: EngineInterface): Promise<void> {
  await look($);
  noteSwap($);
  await followAnswer($);
}

async function contextPercent($: EngineInterface): Promise<number | undefined> {
  return (await $.session.usage()).context.percent;
}

async function judgeRelayedStart($: EngineInterface): Promise<void> {
  if (!kept.isRelayed) return;
  const handoffPercent = (await look($))?.handoffPercent;
  const percent = await contextPercent($);
  const isFull = handoffPercent !== undefined && percent !== undefined && percent >= handoffPercent;
  await keep($, { isRelayed: false });
  if (!isFull) return;
  await noteAsked($, true);
  $.ui.log(RELAYED_FULL);
}

async function askHandoff($: EngineInterface): Promise<void> {
  const handoffPercent = (await look($))?.handoffPercent;
  const percent = await contextPercent($);
  if (handoffPercent === undefined || percent === undefined || percent < handoffPercent) return;
  const { value: isAsked } = await $.state.get(ASKED);
  if (isAsked === true || turnId !== undefined) return;
  await noteAsked($, true);
  if (!(await submit($, { text: handoffAsk(percent) }))) await noteAsked($, false);
}

async function relay($: EngineInterface, doc: string): Promise<void> {
  markedDoc = undefined;
  const text = nextPrompt(doc);
  const before = await $.session.id();
  await $.command.run({ command: 'clear' }).catch(() => undefined);
  if ((await $.session.id()) === before) return $.ui.log(`/clear 를 돌리지 못했습니다 — 새 세션을 열어 직접 보내세요: ${text}`);
  await keep($, { isRelayed: true });
  if (!(await submit($, { text, asUser: true }))) $.ui.log(`자동으로 보내지 못했습니다 — 직접 보내세요: ${text}`);
}

async function refusalOf($: EngineInterface, doc: unknown, agentId: string | undefined): Promise<string | undefined> {
  if (agentId !== undefined) return '서브에이전트는 넘길 수 없습니다 — 주 대화에서 부르세요.';
  if (hasUnreadWords) return '사용자가 방금 쓴 글이 있어 넘기지 않습니다 — 그 글에 먼저 답하고, 물을 것이 없으면 다시 부르세요.';
  if (!isDocPath(doc)) return '인계 문서의 .md 절대경로가 필요합니다(줄바꿈 · 백틱 없이). doc 을 고쳐 다시 부르세요.';
  const isFile = await $.fs.stat(doc).then(({ kind }) => kind === 'file', () => false);
  if (!isFile) return '그 경로에 인계 문서가 없습니다. doc 을 고쳐 다시 부르세요.';
  const handoffPercent = (await look($))?.handoffPercent;
  if (handoffPercent === undefined) return 'cc-relay 확장의 상태를 읽지 못해 자동으로 넘기지 않습니다 — 새 세션을 열어 달라고 사용자에게 알리세요.';
  const percent = await contextPercent($);
  if (percent !== undefined && percent >= handoffPercent) return undefined;
  return '인계 기준 아래라 자동으로 넘기지 않습니다 — 새 세션을 열어 달라고 사용자에게 알리세요.';
}

async function start($: EngineInterface): Promise<void> {
  const home = await $.env.get('HOME');
  if (home === undefined) return;
  root = `${home}/${STATE_FOLDER}`;
  version = (await $.session.version()).version;
  const tokens = await Promise.all([$.env.get('CLAUDE_CODE_OAUTH_TOKEN'), $.env.get('CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR')]);
  hasOwnToken = tokens.some(Boolean);
  configDir = (await $.env.get('CLAUDE_CONFIG_DIR')) || undefined;
  kept = (await $.state.get(KEPT)).value ?? FRESH;
  await $.tool.register({
    name: 'handoff',
    description: TOOL_GUIDE,
    inputSchema: {
      type: 'object',
      properties: { doc: { type: 'string', description: '인계 문서의 절대경로(.md)' } },
      required: ['doc'],
      additionalProperties: false,
    },
    isDeferred: false,
  });
  $.clock.every(CHECK_MS, () => void check($));
  const engine = await look($);
  if (engine === undefined || hasOtherLogin(engine)) return;
  noteSwap($);
  const report = { at: await $.clock.now(), version, rateLimits: [] };
  await writeJson($, reportFile(await $.session.id()), report);
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await start($);
    return next(e);
  });

  on('session.end', async ($, e, next) => {
    await stopWaiting($, e.sessionId);
    await keep($, { ...FRESH, waiting: undefined, hasLeftRequest: false });
    return next(e);
  });

  on('session.measure', async ($, e, next) => {
    const stepStartedAt = reportedStepAt();
    const { rateLimits } = e;
    const engine = await look($);
    if (engine === undefined || hasOtherLogin(engine)) return next(e);
    const sessionId = await $.session.id();
    const at = await $.clock.now();
    void writeJson($, reportFile(sessionId), { at, version, contextPercent: e.context.percent, stepStartedAt, rateLimits });
    if (kept.waiting === undefined && stepStartedAt !== undefined && isOverThreshold(rateLimits, engine)) {
      hasRequestedSwap = true;
      if (kept.hasLeftRequest === true) void keep($, { hasLeftRequest: false });
      void writeJson($, requestFile(sessionId), { reason: 'threshold', stepStartedAt, rateLimits });
    }
    await writing;
    return next(e);
  });

  on('classic.StopFailure', async ($, e, next) => {
    if (e.agent_id === undefined && e.error === 'rate_limit') await waitForLimit($);
    return next(e);
  });

  on('prompt.submit', async ($, e, next) => {
    if (PEOPLE.has(e.origin.kind) && e.isMeta !== true) {
      markedDoc = undefined;
      hasUnreadWords = true;
      await stopWaiting($, await $.session.id());
    }
    return next(e);
  });

  on('turn.start', (_, e, next) => {
    if (e.agentId === undefined) {
      turnId = e.turnId;
      markedDoc = undefined;
    }
    return next(e);
  });

  on('turn.step', async function* ($, e, next) {
    const step = { startedAt: await $.clock.now() };
    const isMain = e.agentId === undefined;
    if (isMain) {
      mainStepAt = step.startedAt;
      hasUnreadWords = false;
    }
    unanswered.add(step);
    const stream = next(e);
    try {
      for await (const piece of stream) {
        if (unanswered.delete(step)) answeredStepAt = step.startedAt;
        yield piece;
      }
    } finally {
      unanswered.delete(step);
    }
    if (isMain) await judgeRelayedStart($);
    return stream.result;
  });

  on('turn.complete', async ($, e, next) => {
    const result = await next(e);
    if (e.agentId !== undefined) return result;
    turnId = undefined;
    if (e.reason === 'answer') $.clock.after(AFTER_HOOKS_MS, () => void (markedDoc === undefined ? askHandoff($) : relay($, markedDoc)));
    return result;
  });

  on('tool.call', (_, e, next) => {
    if (e.agentId === undefined && String(e.tool) !== TOOL) markedDoc = undefined;
    return next(e);
  });

  on('tool.check', { tool: TOOL }, async (_, e, next) => {
    const verdict = await next(e);
    const { decision, rule, hook, plugin, setting } = verdict;
    const isDefaultAsk = decision === 'ask' && [rule, hook, plugin, setting].every(asker => asker === undefined);
    return isDefaultAsk ? { decision: 'allow' } : verdict;
  });

  on('tool.run', { tool: TOOL }, async ($, e) => {
    const { doc } = e as unknown as { readonly doc?: unknown };
    const refusal = await refusalOf($, doc, e.agentId);
    if (refusal !== undefined) return { deny: refusal };
    markedDoc = String(doc);
    return {
      result:
        '넘김 표지를 남겼습니다 — 다른 도구를 쓰지 말고 이 턴을 마치세요. 다른 도구를 쓰면 표지가 지워지니 다 마친 뒤 다시 부르세요.',
    };
  });
};
