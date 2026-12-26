export type LiveRunKind = 'post' | 'preview' | 'open';

export interface LiveLedgerEntry {
  platform: string;
  at: number;
  label?: string;
  kind?: LiveRunKind | 'stop';
  approval?: string;
}

export interface LiveApproval {
  ts?: string;
  live_sns?: Array<{
    kind?: string;
    platform?: string;
    account?: string;
    runs?: number;
    purpose?: string;
  }>;
}

export interface LiveLimits {
  maxPerDay: number;
  minIntervalMs: number;
}

export interface LiveBudgetViolation {
  platform: string;
  used: number;
  planned: number;
  max: number;
}

export interface AccountStop {
  platform: string;
  reason: string;
}

export const MAX_RUNS_PER_DAY: number;
export const MIN_INTERVAL_MS: number;
export const DEFAULT_LIMITS: Readonly<LiveLimits>;

export function defaultLedgerPath(env?: Record<string, string | undefined>): string;
export function defaultApprovalsPath(): string;
export function runsInLastDay(ledger: LiveLedgerEntry[], platform: string, now: number): LiveLedgerEntry[];
export function findBudgetViolations(
  ledger: LiveLedgerEntry[],
  planned: Record<string, number>,
  now: number,
  limits?: LiveLimits,
): LiveBudgetViolation[];
export function nextAllowedAt(
  ledger: LiveLedgerEntry[],
  platform: string,
  now: number,
  limits?: LiveLimits,
): number;
export function findAccountStops(ledger: LiveLedgerEntry[], platforms: string[]): LiveLedgerEntry[];
export function findApproval(
  approvals: LiveApproval[],
  ledger: LiveLedgerEntry[],
  request: { kind: LiveRunKind; platform: string; count?: number },
  now: number,
): LiveApproval | undefined;
export function accountStopFromPage(page: {
  url: string;
  hasPasswordField: boolean;
}): AccountStop | undefined;
export function readAccountStops(pages: unknown[]): Promise<AccountStop[]>;

export interface RealPostGuard {
  ledgerPath: string;
  limits: LiveLimits;
  assertBudget(planned: Record<string, number>): Promise<void>;
  beforePost(platforms: string[], label?: string): Promise<void>;
  stopAccount(platform: string, reason: string): Promise<void>;
}

export function createRealPostGuard(options?: {
  kind?: LiveRunKind;
  ledgerPath?: string;
  approvalsPath?: string;
  limits?: LiveLimits;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: (message: string) => void;
}): RealPostGuard;

export function guardRealPostRequest(platforms: string[], label: string): Promise<void>;
export function guardLivePreview(platforms: string[], label: string): Promise<void>;
export function assertLiveRunApproved(kind: LiveRunKind, planned: Record<string, number>): Promise<void>;
