import { Pool, type PoolClient } from 'pg';
import type { CloudEvent } from '../domain/events.js';
import type { AtomicLedgerJournal } from '../ledger/DoubleEntryLedger.js';
import type { OnRampOrder } from '../service/OnRampService.js';
import type { TreasuryDeliveryResult } from '../treasury/TreasuryDeliveryWorker.js';
import { SepaInstantService } from '../rails/SepaInstantService.js';

const sepaHydrator = new SepaInstantService();

export interface OnRampPersistencePort {
  isConnected(): Promise<boolean>;
  saveOrder(order: OnRampOrder): Promise<void>;
  findOrderById(orderId: string): Promise<OnRampOrder | null>;
  findOrderByIdempotencyKey(idempotencyKey: string): Promise<OnRampOrder | null>;
  findOrderByProviderRef(providerRef: string): Promise<OnRampOrder | null>;
  findOrderBySepaRef(sepaReference: string): Promise<OnRampOrder | null>;
  listOrders?(filters?: { userId?: string; limit?: number }): Promise<OnRampOrder[]>;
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
  saveTreasuryDelivery(delivery: TreasuryDeliveryResult): Promise<void>;
  saveOutboxEvent(event: CloudEvent<Record<string, unknown>>): Promise<void>;
  getLedgerBalanceByAccount(accountCode: string, asset: string): Promise<bigint>;
  getUserSpentMinor(userId: string): Promise<{ dailyMinor: bigint; monthlyMinor: bigint }>;
  close(): Promise<void>;
}

const ORDER_SELECT_COLUMNS = `
  id, idempotency_key, user_id, kyc_check_id, rail, status,
  fiat_amount_minor, fiat_fee_minor, fiat_currency, onxc_amount_nano,
  destination_address, provider_ref, sepa_reference, quote_expires_at,
  created_at, updated_at
`;

function mapRowToOrder(row: any): OnRampOrder {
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
    ...(row.sepa_reference
      ? {
          sepaInstructions: (() => {
            const creditorName = process.env.SEPA_CREDITOR_NAME ?? 'OENEXA CLEARING INSTITUTION';
            const creditorIban = (process.env.SEPA_CREDITOR_IBAN ?? 'DE89370400440532013000')
              .replace(/\s+/g, '')
              .toUpperCase();
            const creditorBic = (process.env.SEPA_CREDITOR_BIC ?? 'COBADEFFXXX').trim().toUpperCase();
            const whole = fiatAmountMinor / 100n;
            const cents = (fiatAmountMinor % 100n).toString().padStart(2, '0');
            return {
              creditorName,
              creditorIban,
              creditorBic,
              reference: row.sepa_reference,
              currency: 'EUR' as const,
              expectedAmountMinor: fiatAmountMinor,
              expectedAmountFormatted: `${whole.toString()}.${cents}`,
              epcQrPayload: sepaHydrator.buildEpcQrPayload({
                creditorName,
                creditorIban,
                creditorBic,
                expectedAmountMinor: fiatAmountMinor,
                reference: row.sepa_reference,
              }),
            };
          })(),
        }
      : {}),
    quoteExpiresAt: new Date(row.quote_expires_at).toISOString(),
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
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
      `SELECT ${ORDER_SELECT_COLUMNS} FROM onramp_orders WHERE id = $1`,
      [orderId]
    );
    return res.rows[0] ? mapRowToOrder(res.rows[0]) : null;
  }

  public async findOrderByIdempotencyKey(idempotencyKey: string): Promise<OnRampOrder | null> {
    const res = await this.pool.query(
      `SELECT ${ORDER_SELECT_COLUMNS} FROM onramp_orders WHERE idempotency_key = $1`,
      [idempotencyKey]
    );
    return res.rows[0] ? mapRowToOrder(res.rows[0]) : null;
  }

  public async findOrderByProviderRef(providerRef: string): Promise<OnRampOrder | null> {
    const res = await this.pool.query(
      `SELECT ${ORDER_SELECT_COLUMNS} FROM onramp_orders WHERE provider_ref = $1`,
      [providerRef]
    );
    return res.rows[0] ? mapRowToOrder(res.rows[0]) : null;
  }

  public async findOrderBySepaRef(sepaReference: string): Promise<OnRampOrder | null> {
    const res = await this.pool.query(
      `SELECT ${ORDER_SELECT_COLUMNS} FROM onramp_orders WHERE sepa_reference = $1`,
      [sepaReference.trim().toUpperCase()]
    );
    return res.rows[0] ? mapRowToOrder(res.rows[0]) : null;
  }

  public async listOrders(filters?: { userId?: string; limit?: number }): Promise<OnRampOrder[]> {
    const limit = Math.min(Math.max(1, filters?.limit ?? 50), 100);
    const res = filters?.userId
      ? await this.pool.query(
          `SELECT ${ORDER_SELECT_COLUMNS} FROM onramp_orders WHERE user_id = $1 ORDER BY created_at DESC LIMIT $2`,
          [filters.userId, limit]
        )
      : await this.pool.query(
          `SELECT ${ORDER_SELECT_COLUMNS} FROM onramp_orders ORDER BY created_at DESC LIMIT $1`,
          [limit]
        );
    return res.rows.map(mapRowToOrder);
  }

  public async updateOrderStatus(order: OnRampOrder): Promise<void> {
    await this.pool.query(
      `UPDATE onramp_orders SET status = $2, updated_at = $3 WHERE id = $1`,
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

  public async saveTreasuryDelivery(delivery: TreasuryDeliveryResult): Promise<void> {
    await this.pool.query(
      `INSERT INTO treasury_deliveries (
        id, order_id, destination_address, amount_nano_onxc,
        tx_hash, block_height, status, attempts, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, 1, $8)
      ON CONFLICT (order_id) DO UPDATE
      SET tx_hash = EXCLUDED.tx_hash,
          block_height = EXCLUDED.block_height,
          status = EXCLUDED.status,
          attempts = treasury_deliveries.attempts + 1,
          updated_at = EXCLUDED.updated_at`,
      [
        delivery.deliveryId,
        delivery.orderId,
        delivery.destinationAddress,
        delivery.amountNanoOnxc.toString(),
        delivery.txHash,
        delivery.blockHeight,
        delivery.status,
        delivery.confirmedAt,
      ]
    );
  }

  public async saveOutboxEvent(event: CloudEvent<Record<string, unknown>>): Promise<void> {
    await this.pool.query(
      `INSERT INTO outbox_events (id, event_type, subject, payload)
       VALUES ($1, $2, $3, $4::jsonb)
       ON CONFLICT (id) DO NOTHING`,
      [event.id, event.type, event.subject ?? '', JSON.stringify(event)]
    );
  }

  public async fetchUnpublishedOutboxEvents(limit = 50): Promise<
    Array<{ id: string; eventType: string; subject: string; payload: Record<string, unknown> }>
  > {
    const res = await this.pool.query(
      `SELECT id, event_type, subject, payload
       FROM outbox_events
       WHERE published_at IS NULL
       ORDER BY created_at ASC
       LIMIT $1`,
      [limit]
    );
    return res.rows.map((r: any) => ({
      id: r.id,
      eventType: r.event_type,
      subject: r.subject,
      payload: r.payload,
    }));
  }

  public async markOutboxEventPublished(id: string): Promise<void> {
    await this.pool.query(
      `UPDATE outbox_events SET published_at = NOW() WHERE id = $1`,
      [id]
    );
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

  public async getUserSpentMinor(userId: string): Promise<{ dailyMinor: bigint; monthlyMinor: bigint }> {
    const res = await this.pool.query(
      `SELECT
         COALESCE(SUM(CASE WHEN created_at >= NOW() - INTERVAL '1 day'  THEN fiat_amount_minor ELSE 0 END), 0) AS daily_minor,
         COALESCE(SUM(CASE WHEN created_at >= NOW() - INTERVAL '30 days' THEN fiat_amount_minor ELSE 0 END), 0) AS monthly_minor
       FROM onramp_orders
       WHERE user_id = $1
         AND status NOT IN ('FAILED', 'REFUNDED')`,
      [userId]
    );
    return {
      dailyMinor: BigInt(String(res.rows[0]?.daily_minor ?? '0')),
      monthlyMinor: BigInt(String(res.rows[0]?.monthly_minor ?? '0')),
    };
  }

  public async close(): Promise<void> {
    await this.pool.end();
  }
}
