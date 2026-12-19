import crypto from 'node:crypto';

export const LedgerAccounts = {
  FIAT_SEPA_CLEARING: '1301',
  FIAT_STRIPE_RECEIVABLE: '1302',
  ONXC_HOT_TREASURY: '1101',
  BUYER_FIAT_LIABILITY: '2101',
  BUYER_ONXC_LIABILITY: '2102',
  ONRAMP_FEE_REVENUE: '4102',
} as const;

export type LedgerAccountCode = (typeof LedgerAccounts)[keyof typeof LedgerAccounts];
export type PostingDirection = 'DEBIT' | 'CREDIT';

export interface AtomicLedgerPosting {
  accountCode: LedgerAccountCode;
  ownerId?: string;
  asset: string;
  direction: PostingDirection;
  /** Exact integer atomic units (fiat minor units or nano-ONXC). Strictly > 0n. */
  amountAtomic: bigint;
}

export interface AtomicLedgerJournal {
  id: string;
  orderId: string;
  journalType: string;
  idempotencyKey: string;
  postings: readonly AtomicLedgerPosting[];
  postedAt: string;
}

/**
 * Append-only, exact BigInt double-entry ledger engine.
 * Enforces SUM(DEBIT) === SUM(CREDIT) per asset and idempotent journal posting.
 */
export class DoubleEntryLedger {
  private journalsById = new Map<string, AtomicLedgerJournal>();
  private journalsByIdempotency = new Map<string, AtomicLedgerJournal>();
  private journalsByOrder = new Map<string, AtomicLedgerJournal[]>();

  public postJournal(params: {
    orderId: string;
    journalType: string;
    idempotencyKey: string;
    postings: AtomicLedgerPosting[];
  }): AtomicLedgerJournal {
    const existing = this.journalsByIdempotency.get(params.idempotencyKey);
    if (existing) {
      return existing;
    }

    if (!Array.isArray(params.postings) || params.postings.length < 2) {
      throw new Error('Double-entry journal requires at least 2 postings.');
    }

    const totalsByAsset = new Map<string, { debit: bigint; credit: bigint }>();
    for (const p of params.postings) {
      if (p.amountAtomic <= 0n) {
        throw new Error(
          `Ledger posting amount must be strictly positive (account ${p.accountCode}, asset ${p.asset}).`
        );
      }
      const asset = p.asset.toUpperCase();
      const entry = totalsByAsset.get(asset) ?? { debit: 0n, credit: 0n };
      if (p.direction === 'DEBIT') {
        entry.debit += p.amountAtomic;
      } else {
        entry.credit += p.amountAtomic;
      }
      totalsByAsset.set(asset, entry);
    }

    for (const [asset, totals] of totalsByAsset.entries()) {
      if (totals.debit !== totals.credit) {
        throw new Error(
          `DOUBLE_ENTRY_VIOLATION for ${asset}: debit=${totals.debit.toString()} != credit=${totals.credit.toString()}`
        );
      }
    }

    const journal: AtomicLedgerJournal = Object.freeze({
      id: crypto.randomUUID(),
      orderId: params.orderId,
      journalType: params.journalType,
      idempotencyKey: params.idempotencyKey,
      postings: Object.freeze(params.postings.map((p) => Object.freeze({ ...p, asset: p.asset.toUpperCase() }))),
      postedAt: new Date().toISOString(),
    });

    this.journalsById.set(journal.id, journal);
    this.journalsByIdempotency.set(journal.idempotencyKey, journal);
    const list = this.journalsByOrder.get(journal.orderId) ?? [];
    list.push(journal);
    this.journalsByOrder.set(journal.orderId, list);

    return journal;
  }

  public getJournalsByOrder(orderId: string): AtomicLedgerJournal[] {
    return [...(this.journalsByOrder.get(orderId) ?? [])];
  }

  /**
   * Computes net signed balance (DEBIT - CREDIT) for an account/asset pair.
   */
  public getAccountBalance(accountCode: LedgerAccountCode, asset: string): bigint {
    const normAsset = asset.toUpperCase();
    let balance = 0n;
    for (const journal of this.journalsById.values()) {
      for (const p of journal.postings) {
        if (p.accountCode === accountCode && p.asset === normAsset) {
          balance += p.direction === 'DEBIT' ? p.amountAtomic : -p.amountAtomic;
        }
      }
    }
    return balance;
  }

  public getJournalCount(): number {
    return this.journalsById.size;
  }
}
