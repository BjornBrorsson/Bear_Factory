import * as fs from 'fs';
import * as path from 'path';

export interface BudgetAccount {
  /** Optional explicit provider/account identity; currency remains the measured unit. */
  accountId?: string;
  currency: string;
  totalCeiling: number;
  totalSpentReported: number;
  totalSpentEstimated: number;
  totalReserved: number;
  isSubscriptionQuota: boolean;
}

export interface AttemptReservation {
  ticketId: string;
  attemptId: string;
  amount: number;
  accountId?: string;
  currency: string;
  timestamp: number;
  leadReviewReserved: number;
  workerReserved: number;
  reconciled: boolean;
}

export interface RateLimitWindow {
  maxRpm: number;
  maxTpm?: number;
  requestTimestamps: number[];
  tokenCounts: { timestamp: number; tokens: number }[];
}

export interface ReservationResult {
  allowed: boolean;
  reservation?: AttemptReservation;
  remainingBefore: number;
  remainingAfter?: number;
  reason?: string;
}

function isNonNegative(value: number): boolean { return Number.isFinite(value) && value >= 0; }
function accountKey(value: string, explicit = false): string { return (explicit ? 'account:' : 'currency:') + value.toUpperCase(); }

export class BudgetManager {
  private readonly storePath: string;
  private accounts: Map<string, BudgetAccount> = new Map();
  private activeReservations: Map<string, AttemptReservation> = new Map();
  private rateLimits: Map<string, RateLimitWindow> = new Map();

  constructor(public readonly workspaceRoot: string) {
    this.storePath = path.join(workspaceRoot, '.agentic-kanban', 'runtime', 'budgets.json');
    this.loadState();
  }

  /**
   * Initializes or updates a budget account.
   */
  public registerAccount(account: BudgetAccount): void {
    if (!account.currency?.trim() || (account.accountId !== undefined && !account.accountId.trim()) ||
        ![account.totalCeiling, account.totalSpentReported, account.totalSpentEstimated, account.totalReserved].every(isNonNegative)) {
      throw new Error('Invalid budget account');
    }
    const key = accountKey(account.accountId || account.currency, account.accountId !== undefined);
    const prior = this.accounts.get(key);
    if (prior && (prior.currency.toUpperCase() !== account.currency.toUpperCase() || prior.isSubscriptionQuota !== account.isSubscriptionQuota)) {
      throw new Error('Cannot change unit type of existing budget account');
    }
    // Updating a ceiling must never silently erase prior spending or reservations.
    this.accounts.set(key, { ...account, currency: account.currency.toUpperCase(),
      totalSpentReported: Math.max(account.totalSpentReported, prior?.totalSpentReported || 0),
      totalSpentEstimated: Math.max(account.totalSpentEstimated, prior?.totalSpentEstimated || 0),
      totalReserved: Math.max(account.totalReserved, prior?.totalReserved || 0) });
    this.saveState();
  }

  public getProviderAccount(accountId: string): BudgetAccount | undefined {
    const account = this.accounts.get(accountKey(accountId, true));
    return account ? { ...account } : undefined;
  }

  public getAccount(currency: string): BudgetAccount {
    const key = accountKey(currency);
    if (!this.accounts.has(key)) {
      this.accounts.set(key, {
        currency: currency.toUpperCase(),
        totalCeiling: 100.0, // Default ceiling
        totalSpentReported: 0,
        totalSpentEstimated: 0,
        totalReserved: 0,
        isSubscriptionQuota: false
      });
    }
    return this.accounts.get(key)!;
  }

  /**
   * Atomically reserves funds before dispatch.
   * Pre-dispatch check: Halts immediately if available funds < reservation.
   * Enforces Lead Review reserve priority (holds minimum reserve for final review).
   */
  public reserve(params: {
    ticketId: string;
    attemptId: string;
    totalAmount: number;
    currency?: string;
    accountId?: string;
    leadReviewPortion?: number;
  }): ReservationResult {
    if (!params.ticketId || !params.attemptId || (params.accountId !== undefined && !params.accountId.trim()) || !isNonNegative(params.totalAmount) ||
        (params.leadReviewPortion !== undefined && (!isNonNegative(params.leadReviewPortion) || params.leadReviewPortion > params.totalAmount))) {
      return { allowed: false, remainingBefore: 0, reason: 'Invalid budget reservation' };
    }
    if (this.activeReservations.has(params.attemptId)) return { allowed: false, remainingBefore: 0, reason: 'Duplicate reservation' };
    const account = params.accountId ? this.accounts.get(accountKey(params.accountId, true)) : this.getAccount(params.currency || 'EUR');
    if (!account || (params.currency && account.currency !== params.currency.toUpperCase())) {
      return { allowed: false, remainingBefore: 0, reason: 'Unknown budget account or mismatched unit' };
    }
    const currency = account.currency;

    const available = account.totalCeiling - (account.totalSpentReported + account.totalSpentEstimated + account.totalReserved);

    if (available < params.totalAmount) {
      return {
        allowed: false,
        remainingBefore: available,
        reason: `Budget exhausted: Available ${available.toFixed(2)} ${currency} is less than requested reservation ${params.totalAmount.toFixed(2)} ${currency}.`
      };
    }

    const leadReviewReserved = params.leadReviewPortion ?? Math.min(params.totalAmount * 0.3, 0.5);
    const workerReserved = Math.max(0, params.totalAmount - leadReviewReserved);

    account.totalReserved += params.totalAmount;

    const reservation: AttemptReservation = {
      ticketId: params.ticketId,
      attemptId: params.attemptId,
      amount: params.totalAmount,
      accountId: params.accountId,
      currency,
      timestamp: Date.now(),
      leadReviewReserved,
      workerReserved,
      reconciled: false
    };

    this.activeReservations.set(params.attemptId, reservation);
    this.saveState();

    return {
      allowed: true,
      reservation,
      remainingBefore: available,
      remainingAfter: available - params.totalAmount
    };
  }

  /**
   * Reconciles actual spending when attempt completes.
   * Decrements reservation and increments spent account balance.
   */
  public reconcile(params: {
    attemptId: string;
    actualSpent: number;
    isReported?: boolean;
  }): void {
    const reservation = this.activeReservations.get(params.attemptId);
    if (!reservation || reservation.reconciled) {
      return;
    }

    if (!isNonNegative(params.actualSpent)) throw new Error('Invalid reconciled usage');
    const account = this.accounts.get(accountKey(reservation.accountId || reservation.currency, reservation.accountId !== undefined));
    if (!account) throw new Error('Budget account missing for reservation');
    account.totalReserved = Math.max(0, account.totalReserved - reservation.amount);

    if (params.isReported) {
      account.totalSpentReported += params.actualSpent;
    } else {
      account.totalSpentEstimated += params.actualSpent;
    }

    reservation.reconciled = true;
    this.activeReservations.delete(params.attemptId);
    this.saveState();
  }

  /** Settle only compatible reported units. Missing/mismatched usage is conservatively estimated at the full reservation. */
  public settleUsage(attemptId: string, usage?: { currency?: string; units: number; isSubscriptionUnits: boolean }): { spent: number; reported: boolean } | undefined {
    const reservation = this.activeReservations.get(attemptId);
    if (!reservation) return undefined;
    const account = this.accounts.get(accountKey(reservation.accountId || reservation.currency, reservation.accountId !== undefined));
    if (!account) throw new Error('Budget account missing for reservation');
    const reported = !!usage && usage.currency?.toUpperCase() === account.currency &&
      usage.isSubscriptionUnits === account.isSubscriptionQuota && isNonNegative(usage.units);
    const spent = reported ? usage!.units : reservation.amount;
    this.reconcile({ attemptId, actualSpent: spent, isReported: reported });
    return { spent, reported };
  }

  /**
   * Releases full reservation if attempt cancelled or aborted before execution.
   */
  public releaseReservation(attemptId: string): void {
    const reservation = this.activeReservations.get(attemptId);
    if (reservation && !reservation.reconciled) {
      const account = this.accounts.get(accountKey(reservation.accountId || reservation.currency, reservation.accountId !== undefined));
      if (!account) throw new Error('Budget account missing for reservation');
      account.totalReserved = Math.max(0, account.totalReserved - reservation.amount);
      this.activeReservations.delete(attemptId);
      this.saveState();
    }
  }

  /**
   * Checks rate limit for a provider (RPM / TPM sliding window).
   */
  public checkRateLimit(providerId: string, maxRpm: number, tokensRequested?: number, maxTpm?: number): boolean {
    const now = Date.now();
    let window = this.rateLimits.get(providerId);
    if (!window) {
      window = { maxRpm, maxTpm, requestTimestamps: [], tokenCounts: [] };
      this.rateLimits.set(providerId, window);
    }

    // Prune requests older than 60 seconds
    window.requestTimestamps = window.requestTimestamps.filter(t => now - t < 60000);
    window.tokenCounts = window.tokenCounts.filter(t => now - t.timestamp < 60000);

    if (window.requestTimestamps.length >= maxRpm) {
      return false; // RPM exceeded
    }

    if (maxTpm && tokensRequested) {
      const currentTokens = window.tokenCounts.reduce((sum, t) => sum + t.tokens, 0);
      if (currentTokens + tokensRequested > maxTpm) {
        return false; // TPM exceeded
      }
    }

    window.requestTimestamps.push(now);
    if (tokensRequested) {
      window.tokenCounts.push({ timestamp: now, tokens: tokensRequested });
    }

    return true;
  }

  private loadState(): void {
    if (!fs.existsSync(this.storePath)) return;
    const raw = JSON.parse(fs.readFileSync(this.storePath, 'utf8'));
    if (!Array.isArray(raw.accounts) || !Array.isArray(raw.reservations)) throw new Error('Invalid budget ledger; manual reconciliation required');
    for (const acc of raw.accounts as BudgetAccount[]) {
      if (!acc.currency || ![acc.totalCeiling, acc.totalSpentReported, acc.totalSpentEstimated, acc.totalReserved].every(isNonNegative)) {
        throw new Error('Invalid persisted budget account');
      }
      const key = accountKey(acc.accountId || acc.currency, acc.accountId !== undefined);
      if (this.accounts.has(key)) throw new Error('Duplicate persisted budget account');
      this.accounts.set(key, acc);
    }
    const reservedByAccount = new Map<string, number>();
    for (const reservation of raw.reservations as AttemptReservation[]) {
      if (!reservation.attemptId || !isNonNegative(reservation.amount) || reservation.reconciled || this.activeReservations.has(reservation.attemptId)) throw new Error('Invalid persisted reservation');
      const key = accountKey(reservation.accountId || reservation.currency, reservation.accountId !== undefined);
      const account = this.accounts.get(key);
      if (!account || account.currency !== reservation.currency) throw new Error('Reservation without matching budget account');
      this.activeReservations.set(reservation.attemptId, reservation);
      reservedByAccount.set(key, (reservedByAccount.get(key) || 0) + reservation.amount);
    }
    // Old releases could lose reservation identities after restart. Retain the larger total, never silently free funds.
    for (const [key, total] of reservedByAccount) {
      const account = this.accounts.get(key)!;
      account.totalReserved = Math.max(account.totalReserved, total);
    }
  }

  private saveState(): void {
    const dir = path.dirname(this.storePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const data = {
      accounts: Array.from(this.accounts.values()),
      reservations: Array.from(this.activeReservations.values()),
      updatedAt: Date.now()
    };
    const temp = this.storePath + '.tmp-' + process.pid;
    fs.writeFileSync(temp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(temp, this.storePath);
  }
}
