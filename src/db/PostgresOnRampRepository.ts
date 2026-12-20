import { Pool, type PoolClient } from 'pg';
import type { AtomicLedgerJournal } from '../ledger/DoubleEntryLedger.js';
import type { OnRampOrder } from '../service/OnRampService.js';

export interface OnRampPersistencePort {
  isConnected(): Promise<boolean>;
  saveOrder(order: OnRampOrder): Promise<void>;
  findOrderById(orderId: string): Promise<OnRampOrder | null>;
  updateOrderStatus(order: OnRampOrder): Promise<void>;
  recordWebhookIfNew(params: {
    id: string;
    provider: 'STRIPE' | 'SEPA_EMI';
    providerEventId: string;
    eventType: string;
    orderId?: string;
    payloadSha256: string;
  }): Promise<boolean>;
  saveLedgerJournal(journal: AtomicLedgerJournal): Promise<void>;
  getLedgerBalanceByAccount(accountCode: string, asset: string): Promise<bigint>;
  close(): Promise<void>;
}

/**
 * ACID PostgreSQL persistence repository for `db_oenexa_pay`.
 * Uses parameterized SQL exclusively and atomic transactions for double-entry journals.
 */
export class PostgresOnRampRepository implements OnRampPersistencePort {
  private readonly pool: Pool;

  constructor(connectionString: string) {
    this.pool = new Pool({
      connectionString,
      max: 10,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 5_000,
    });
  }

  public async isConnected(): Promise<boolean> {
    try {
      await this.pool.query('SELECT 1');
      return true;
    } catch {
      return false;
    }
  }

  public async saveOrder(order: OnRampOrder): Promise<void> {
    await this.pool.query(
      `INSERT INTO onramp_orders (
        id, idempotency_key, user_id, kyc_check_id, rail, status,
        fiat_amount_minor, fiat_fee_minor, fiat_currency, onxc_amount_nano,
        destination_address, provider_ref, sepa_reference, quote_expires_at,
        created_at, updated_at
      ) VALUES (
        $1, $2, $3, $4, $5, $6,
        $7, $8, $9, $10,
        $11, $12, $13, $14,
        $15, $16
      )
      ON CONFLICT (idempotency_key) DO NOTHING`,
      [
        order.id,
        order.idempotencyKey,
        order.userId,
        order.kycCheckId,
        order.rail,
        order.status,
        order.fiatAmountMinor.toString(),
        order.fiatFeeMinor.toString(),
        order.fiatCurrency,
        order.onxcAmountNano.toString(),
        order.destinationAddress,
        order.providerRef ?? null,
        order.sepaInstructions?.reference ?? null,
        order.quoteExpiresAt,
        order.createdAt,
        order.updatedAt,
      ]
    );
  }

  public async findOrderById(orderId: string): Promise<OnRampOrder | null> {
    const res = await this.pool.query(
      `SELECT id, idempotency_key, user_id, kyc_check_id, rail, status,
              fiat_amount_minor, fiat_fee_minor, fiat_currency, onxc_amount_nano,
              destination_address, provider_ref, sepa_reference, quote_expires_at,
              created_at, updated_at
       FROM onramp_orders
       WHERE id = $1`,
      [orderId]
    );
    const row = res.rows[0];
    if (!row) return null;

    const fiatAmountMinor = BigInt(row.fiat_amount_minor);
    const fiatFeeMinor = BigInt(row.fiat_fee_minor);
    return {
      id: row.id,
      idempotencyKey: row.idempotency_key,
      userId: row.user_id,
      kycCheckId: row.kyc_check_id,
      rail: row.rail,
      status: row.status,
      fiatAmountMinor,
      fiatFeeMinor,
      fiatNetMinor: fiatAmountMinor - fiatFeeMinor,
      fiatCurrency: String(row.fiat_currency).trim(),
      onxcAmountNano: BigInt(row.onxc_amount_nano),
      destinationAddress: row.destination_address,
      ...(row.provider_ref ? { providerRef: row.provider_ref } : {}),
      quoteExpiresAt: new Date(row.quote_expires_at).toISOString(),
      createdAt: new Date(row.created_at).toISOString(),
      updatedAt: new Date(row.updated_at).toISOString(),
    };
  }

  public async updateOrderStatus(order: OnRampOrder): Promise<void> {
    await this.pool.query(
      `UPDATE onramp_orders
       SET status = $2, updated_at = $3
       WHERE id = $1`,
      [order.id, order.status, order.updatedAt]
    );
  }

  public async recordWebhookIfNew(params: {
    id: string;
    provider: 'STRIPE' | 'SEPA_EMI';
    providerEventId: string;
    eventType: string;
    orderId?: string;
    payloadSha256: string;
  }): Promise<boolean> {
    const res = await this.pool.query(
      `INSERT INTO webhook_events (id, provider, provider_event_id, event_type, order_id, payload_sha256)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (provider, provider_event_id) DO NOTHING`,
      [
        params.id,
        params.provider,
        params.providerEventId,
        params.eventType,
        params.orderId ?? null,
        params.payloadSha256,
      ]
    );
    return (res.rowCount ?? 0) > 0;
  }

  public async saveLedgerJournal(journal: AtomicLedgerJournal): Promise<void> {
    let client: PoolClient | undefined;
    try {
      client = await this.pool.connect();
      await client.query('BEGIN');
      const insertJournal = await client.query(
        `INSERT INTO ledger_journals (id, order_id, journal_type, idempotency_key, posted_at)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (idempotency_key) DO NOTHING`,
        [journal.id, journal.orderId, journal.journalType, journal.idempotencyKey, journal.postedAt]
      );

      if ((insertJournal.rowCount ?? 0) > 0) {
        for (const p of journal.postings) {
          await client.query(
            `INSERT INTO ledger_postings (journal_id, account_code, owner_id, asset, direction, amount_atomic)
             VALUES ($1, $2, $3, $4, $5, $6)`,
            [journal.id, p.accountCode, p.ownerId ?? null, p.asset, p.direction, p.amountAtomic.toString()]
          );
        }
      }
      await client.query('COMMIT');
    } catch (err) {
      if (client) {
        await client.query('ROLLBACK').catch(() => undefined);
      }
      throw err;
    } finally {
      client?.release();
    }
  }

  public async getLedgerBalanceByAccount(accountCode: string, asset: string): Promise<bigint> {
    const res = await this.pool.query(
      `SELECT COALESCE(
         SUM(CASE WHEN direction = 'DEBIT' THEN amount_atomic ELSE -amount_atomic END),
         0
       ) AS net_balance
       FROM ledger_postings
       WHERE account_code = $1 AND asset = $2`,
      [accountCode, asset.toUpperCase()]
    );
    return BigInt(String(res.rows[0]?.net_balance ?? '0'));
  }

  public async close(): Promise<void> {
    await this.pool.end();
  }
}
