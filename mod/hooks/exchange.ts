export const STATE_FOLDER = 'Library/Application Support/cc-relay';
const FORMAT = 1;

export interface RateLimit {
  readonly kind: string;
  readonly percentUsed: number;
  readonly resetsAt?: string;
}

export interface TabReport {
  readonly at: number;
  readonly version: string;
  readonly contextPercent?: number;
  readonly stepStartedAt?: number;
  readonly rateLimits: readonly RateLimit[];
}

export interface TabRequest {
  readonly reason: 'threshold' | 'limit';
  readonly stepStartedAt: number;
  readonly rateLimits: readonly RateLimit[];
}

export interface Swap {
  readonly at: number;
  readonly from: { readonly name: string };
  readonly to: { readonly name: string };
  readonly reason: 'threshold' | 'limit' | 'menu' | 'login';
  readonly percent?: number;
}

export interface EngineView {
  readonly format: number;
  readonly current?: { readonly thresholds: { readonly fiveHour: number; readonly sevenDay: number } };
  readonly handoffPercent?: number;
  readonly configDir?: string;
  readonly lastSwap?: Swap;
  readonly waits: Readonly<Record<string, { readonly stepStartedAt: number }>>;
  readonly answers: Readonly<
    Record<string, { readonly stepStartedAt: number } & ({ readonly kind: 'continue'; readonly after: number } | { readonly kind: 'giveUp' })>
  >;
}

export type Move = 'send' | 'stop' | 'hold' | 'unseen';

const REASONS: Readonly<Record<Swap['reason'], string>> = {
  threshold: '임계',
  limit: '한도 오류',
  menu: '메뉴',
  login: '직접 로그인',
};

export function reportFile(sessionId: string): string {
  return `sessions/${sessionId}.json`;
}

export function requestFile(sessionId: string): string {
  return `requests/${sessionId}.json`;
}

export function readView(text: string): EngineView | undefined {
  try {
    const view = JSON.parse(text) as EngineView | null;
    return view?.format === FORMAT ? view : undefined;
  } catch {
    return undefined;
  }
}

export function isManagedLogin({ configDir }: EngineView, ownConfigDir: string | undefined): boolean {
  return configDir === ownConfigDir;
}

export function isOverThreshold(rateLimits: readonly RateLimit[], { current }: EngineView): boolean {
  if (current === undefined) return false;
  const limits = new Map([
    ['five_hour', current.thresholds.fiveHour],
    ['seven_day', current.thresholds.sevenDay],
  ]);
  return rateLimits.some(({ kind, percentUsed }) => percentUsed >= (limits.get(kind) ?? Number.POSITIVE_INFINITY));
}

export function nextMove(sessionId: string, stepStartedAt: number, view: EngineView, now: number): Move {
  const answer = view.answers[sessionId];
  if (answer?.stepStartedAt === stepStartedAt) {
    if (answer.kind === 'giveUp') return 'stop';
    return now >= answer.after ? 'send' : 'hold';
  }
  return view.waits[sessionId]?.stepStartedAt === stepStartedAt ? 'hold' : 'unseen';
}

export function swapLine({ from, to, reason, percent }: Swap): string {
  const why = percent === undefined ? REASONS[reason] : `${REASONS[reason]} ${percent}%`;
  return `계정 교체 ${from.name} → ${to.name} (${why})`;
}

export function isDocPath(doc: unknown): doc is string {
  return typeof doc === 'string' && doc.startsWith('/') && doc.endsWith('.md') && !/[\u0000-\u001f\u007f`]/.test(doc);
}

export function nextPrompt(doc: string): string {
  return `\`${doc}\` 를 읽고 다음 단계를 진행하자`;
}

export function handoffAsk(percent: number): string {
  return `[cc-relay] 맥락 ${percent}% — 인계 기준에 닿았습니다. 인계 문서를 갱신하고, handoff 도구 설명의 조건을 모두 채우면 그 도구를 부르세요. 물을 것이 있으면 부르지 말고 물으세요.`;
}
