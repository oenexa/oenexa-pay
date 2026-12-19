import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import { PaymentService } from '../service/PaymentService.js';
import {
  IdempotencyConflictError,
  PaymentValidationError,
  isValidHexAddress,
  isValidIban,
  validateMerchantInput,
} from '../validation/paymentValidator.js';
import { server } from '../index.js';

describe('Strict Payment Input & Schema Validation', () => {
  it('validates strict decimal amounts and rejects malformed, zero, negative, or oversized amounts', () => {
    const service = new PaymentService();
    const badAmounts = ['', '0', '0.0000', '-10', '100abc', '1e5', '12.123456789', '1000000001'];

    for (const amount of badAmounts) {
      expect(() =>
        service.createIntent({
          merchantId: 'mch_valid_01',
          amount,
          currency: 'EUR',
          rail: 'SEPA_INSTANT',
          idempotencyKey: 'idemp_valid_key_001',
        })
      ).toThrow(PaymentValidationError);
    }
  });

  it('enforces currency and rail compatibility via FiatCurrencyRegistry and supported crypto set', () => {
    const service = new PaymentService();

    // USD is not supported on SEPA_INSTANT
    expect(() =>
      service.createIntent({
        merchantId: 'mch_valid_01',
        amount: '50.00',
        currency: 'USD',
        rail: 'SEPA_INSTANT',
        idempotencyKey: 'idemp_rail_mismatch_1',
      })
    ).toThrow(PaymentValidationError);

    // ONXC is not supported on CARD
    expect(() =>
      service.createIntent({
        merchantId: 'mch_valid_01',
        amount: '50.00',
        currency: 'ONXC',
        rail: 'CARD',
        idempotencyKey: 'idemp_rail_mismatch_2',
      })
    ).toThrow(PaymentValidationError);

    // Unknown currency rejected on ONXC_NATIVE
    expect(() =>
      service.createIntent({
        merchantId: 'mch_valid_01',
        amount: '50.00',
        currency: 'FAKECOIN',
        rail: 'ONXC_NATIVE',
        idempotencyKey: 'idemp_rail_mismatch_3',
      })
    ).toThrow(PaymentValidationError);

    // Invalid rail rejected at runtime
    expect(() =>
      service.createIntent({
        merchantId: 'mch_valid_01',
        amount: '50.00',
        currency: 'EUR',
        rail: 'WIRE_TRANSFER' as any,
        idempotencyKey: 'idemp_rail_mismatch_4',
      })
    ).toThrow(PaymentValidationError);
  });

  it('validates hex payout addresses (20B/32B) and ISO 7064 Mod-97 IBAN checksums', () => {
    const validAddr20 = `0x${'ab'.repeat(20)}`;
    const validAddr32 = `0x${'cd'.repeat(32)}`;
    expect(isValidHexAddress(validAddr20)).toBe(true);
    expect(isValidHexAddress(validAddr32)).toBe(true);
    expect(isValidHexAddress('0x1234')).toBe(false);
    expect(isValidHexAddress('not-an-address')).toBe(false);

    // Official German test IBAN (valid Mod-97) vs corrupted check digits
    expect(isValidIban('DE89 3704 0044 0532 0130 00')).toBe(true);
    expect(isValidIban('DE00 3704 0044 0532 0130 00')).toBe(false);
    expect(isValidIban('INVALID-IBAN')).toBe(false);

    const service = new PaymentService();
    const { intent } = service.createIntent({
      merchantId: 'mch_addr_check',
      amount: '25.50',
      currency: 'ONXC',
      rail: 'ONXC_NATIVE',
      idempotencyKey: 'idemp_addr_valid_01',
      payoutAddress: validAddr32,
      sepaIban: 'DE89 3704 0044 0532 0130 00',
    });
    expect(intent.payoutAddress).toBe(validAddr32);
    expect(intent.sepaIban).toBe('DE89370400440532013000');

    expect(() =>
      service.createIntent({
        merchantId: 'mch_addr_check',
        amount: '25.50',
        currency: 'EUR',
        rail: 'SEPA_INSTANT',
        idempotencyKey: 'idemp_addr_invalid_01',
        sepaIban: 'DE00370400440532013000',
      })
    ).toThrow(PaymentValidationError);
  });

  it('rejects idempotencyKey reuse when payment parameters differ (fail-closed 409)', () => {
    const service = new PaymentService();
    service.createIntent({
      merchantId: 'mch_conflict_test',
      amount: '100.00',
      currency: 'EUR',
      rail: 'SEPA_INSTANT',
      idempotencyKey: 'idemp_conflict_key_1',
    });

    expect(() =>
      service.createIntent({
        merchantId: 'mch_conflict_test',
        amount: '200.00',
        currency: 'EUR',
        rail: 'SEPA_INSTANT',
        idempotencyKey: 'idemp_conflict_key_1',
      })
    ).toThrow(IdempotencyConflictError);
  });

  it('validates merchant registration payloads and refund inputs strictly', () => {
    const merchant = validateMerchantInput({
      id: 'mch_eu_store',
      name: 'OENEXA Flagship Store',
      payoutAddress: `0x${'11'.repeat(32)}`,
      sepaIban: 'DE89370400440532013000',
      activeRails: ['ONXC_NATIVE', 'SEPA_INSTANT'],
    });
    expect(merchant.id).toBe('mch_eu_store');

    expect(() =>
      validateMerchantInput({
        id: 'x',
        name: '',
        payoutAddress: 'bad',
        activeRails: [],
      })
    ).toThrow(PaymentValidationError);

    const service = new PaymentService();
    const { intent } = service.createIntent({
      merchantId: 'mch_refund_val',
      amount: '75.00',
      currency: 'EUR',
      rail: 'CARD',
      idempotencyKey: 'idemp_refund_val_01',
    });
    service.settlePayment(intent.id);

    expect(() =>
      service.refundPayment({
        intentId: intent.id,
        amount: '10abc',
        reason: 'Valid reason',
      })
    ).toThrow(PaymentValidationError);

    expect(() =>
      service.refundPayment({
        intentId: intent.id,
        amount: '10.00',
        reason: 'no',
      })
    ).toThrow(PaymentValidationError);
  });
});

describe('OENEXA Pay HTTP Validation Error Contracts', () => {
  let serverPort: number;

  beforeAll(async () => {
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (typeof addr === 'object' && addr) {
          serverPort = addr.port;
        }
        resolve();
      });
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  function sendJson(
    method: string,
    path: string,
    body?: unknown,
    extraHeaders: Record<string, string> = {}
  ): Promise<{ status: number; body: any }> {
    return new Promise((resolve, reject) => {
      const payload = body !== undefined ? JSON.stringify(body) : '';
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port: serverPort,
          path,
          method,
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(payload),
            ...extraHeaders,
          },
        },
        (res) => {
          let chunks = '';
          res.on('data', (d) => (chunks += d.toString()));
          res.on('end', () => {
            resolve({ status: res.statusCode || 500, body: JSON.parse(chunks) });
          });
        }
      );
      req.on('error', reject);
      if (payload) req.write(payload);
      req.end();
    });
  }

  it('returns structured 400 validation issues, 409 idempotency conflicts, and supports Idempotency-Key header', async () => {
    const badRes = await sendJson('POST', '/api/pay/intent', {
      merchantId: '!',
      amount: '-50',
      currency: 'ZZZ',
      rail: 'UNKNOWN',
      idempotencyKey: 'short',
    });
    expect(badRes.status).toBe(400);
    expect(badRes.body.code).toBe('VALIDATION_ERROR');
    expect(Array.isArray(badRes.body.issues)).toBe(true);
    expect(badRes.body.issues.length).toBeGreaterThanOrEqual(4);

    // Non-object JSON body rejected cleanly
    const arrayRes = await sendJson('POST', '/api/pay/intent', ['not', 'an', 'object']);
    expect(arrayRes.status).toBe(400);
    expect(arrayRes.body.code).toBe('VALIDATION_ERROR');

    // Idempotency-Key header accepted when body omits idempotencyKey
    const headerRes = await sendJson(
      'POST',
      '/api/pay/intent',
      {
        merchantId: 'mch_header_test',
        amount: '42.00',
        currency: 'EUR',
        rail: 'SEPA_INSTANT',
      },
      { 'Idempotency-Key': 'idemp_header_key_001' }
    );
    expect(headerRes.status).toBe(201);
    expect(headerRes.body.data.idempotencyKey).toBe('idemp_header_key_001');

    // Reusing the same Idempotency-Key with a different amount returns HTTP 409
    const conflictRes = await sendJson(
      'POST',
      '/api/pay/intent',
      {
        merchantId: 'mch_header_test',
        amount: '99.00',
        currency: 'EUR',
        rail: 'SEPA_INSTANT',
      },
      { 'Idempotency-Key': 'idemp_header_key_001' }
    );
    expect(conflictRes.status).toBe(409);
    expect(conflictRes.body.code).toBe('IDEMPOTENCY_CONFLICT');
  });
});
