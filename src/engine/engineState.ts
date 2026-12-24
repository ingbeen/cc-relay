import type { AccountBook, Thresholds } from '../accounts/registry';
import type { ApiFailure } from '../anthropic/oauth';
import type { Usage } from '../anthropic/usage';
import type { FormatCheckResult } from '../claude/formatCheck';
import type { StateDir } from './stateDir';

const FILE = 'state.json';
const FORMAT = 1;
const KEPT_ANSWERS = 50;

export type WindowName = keyof Usage;

export interface HeldWindow {
  readonly name: WindowName;
  readonly endsAt: number;
}

export interface Reading {
  readonly usage?: Usage;
  readonly at?: number;
  readonly triedAt: number;
  readonly failure?: Pick<ApiFailure, 'kind' | 'reason'> & { readonly since: number; readonly retryAt?: number };
}

export interface NamedAccount {
  readonly uuid: string;
  readonly name: string;
}

export type SwapReason = 'threshold' | 'limit' | 'menu' | 'login';

export interface SwapRecord {
  readonly at: number;
  readonly from: NamedAccount;
  readonly to: NamedAccount;
  readonly reason: SwapReason;
  readonly percent?: number;
}

export interface Stop {
  readonly kind: 'failures' | 'notRestored' | 'mixed' | 'unregistered';
  readonly reason: string;
  readonly at: number;
}

export interface Wait {
  readonly stepStartedAt: number;
  readonly seenAt: number;
  readonly blocked?: readonly HeldWindow[];
}

export type TabAnswer =
  | { readonly stepStartedAt: number; readonly kind: 'continue'; readonly after: number }
  | { readonly stepStartedAt: number; readonly kind: 'giveUp'; readonly blocked: readonly HeldWindow[] };

export type MenuAnswer = { readonly kind: 'done' } | { readonly kind: 'refused'; readonly reason: string };

export interface EngineState {
  readonly format: typeof FORMAT;
  current?: NamedAccount & { readonly thresholds: Thresholds };
  handoffPercent?: number;
  configDir?: string;
  lastSwap?: SwapRecord;
  check: { readonly kind: 'pending' } | FormatCheckResult;
  passedVersions: readonly string[];
  failedVersions: readonly string[];
  failures: number;
  stop?: Stop;
  refusal?: string;
  shortage?: { readonly earliestReset?: number; readonly willResume: boolean };
  areIdleReadingsFailing: boolean;
  trouble?: string;
  readings: Record<string, Reading>;
  waits: Record<string, Wait>;
  answers: Record<string, TabAnswer>;
  modelLimitedAt: Record<string, number>;
  menuAnswers: Record<string, MenuAnswer>;
  alerted: readonly string[];
}

export interface Snapshot {
  readonly state: EngineState;
  readonly book: AccountBook;
}

function emptyState(): EngineState {
  return {
    format: FORMAT,
    check: { kind: 'pending' },
    passedVersions: [],
    failedVersions: [],
    failures: 0,
    areIdleReadingsFailing: false,
    readings: {},
    waits: {},
    answers: {},
    modelLimitedAt: {},
    menuAnswers: {},
    alerted: [],
  };
}

export function isSwapAllowed({ check, stop }: EngineState): boolean {
  return check.kind === 'passed' && stop === undefined;
}

export function keepAnswer<T>(answers: Record<string, T>, id: string, answer: T): void {
  delete answers[id];
  answers[id] = answer;
  for (const old of Object.keys(answers).slice(0, -KEPT_ANSWERS)) delete answers[old];
}

export async function readState(dir: StateDir): Promise<EngineState> {
  const stored = (await dir.readJson(FILE).catch(() => undefined)) as Partial<EngineState> | null | undefined;
  return stored?.format === FORMAT ? { ...emptyState(), ...stored } : emptyState();
}

export class StateFile {
  data = emptyState();
  private written = '';

  constructor(
    private readonly dir: StateDir,
    private readonly mustLead: () => Promise<void>,
  ) {}

  async load(): Promise<void> {
    this.data = { ...(await readState(this.dir)), check: { kind: 'pending' } };
    this.written = '';
  }

  async save(): Promise<void> {
    const text = JSON.stringify(this.data);
    if (text === this.written) return;
    await this.mustLead();
    await this.dir.writeJson(FILE, this.data);
    this.written = text;
  }
}
