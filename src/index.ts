import http from 'node:http';
import { PaymentService } from './service/PaymentService.js';
import { MerchantSettlementLedgerBridge } from './service/MerchantSettlementLedgerBridge.js';
import { FiatCurrencyRegistry } from './registry/FiatCurrencyRegistry.js';
import {
  IdempotencyConflictError,
  PaymentValidationError,
  validateSettlePaymentInput,
} from './validation/paymentValidator.js';
import { StripeWebhookVerificationError } from './adapters/StripeCardAdapter.js';
import { ComplianceBlockedError, ComplianceUnavailableError } from './compliance/ComplianceGate.js';

export * from './domain/types.js';
export * from './domain/events.js';
export * from './service/PaymentService.js';
export * from './service/MerchantSettlementLedgerBridge.js';
export * from './service/Iso20022MessageService.js';
export * from './registry/FiatCurrencyRegistry.js';
export * from './validation/paymentValidator.js';
export * from './ledger/DoubleEntryLedger.js';
export * from './adapters/StripeCardAdapter.js';
export * from './compliance/ComplianceGate.js';
export * from './rails/SepaInstantService.js';
export * from './treasury/TreasuryDeliveryWorker.js';
export * from './service/OnRampService.js';

export const pay = new PaymentService();
export const settlementBridge = new MerchantSettlementLedgerBridge();
const PORT = Number(process.env.PORT) || 8086;

function parseJsonBody(req: http.IncomingMessage): Promise<any> {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk.toString();
      if (body.length > 1e6) {
        req.destroy();
        reject(new Error('Payload too large'));
      }
    });
    req.on('end', () => {
      if (!body.trim()) return resolve({});
      try {
        resolve(JSON.parse(body));
      } catch (err) {
        reject(new Error('Malformed JSON payload'));
      }
    });
    req.on('error', reject);
  });
}

export const server = http.createServer(async (req, res) => {
  res.setHeader('Content-Type', 'application/json');

  const url = req.url || '';
  const method = req.method || 'GET';

  try {
    if (url === '/health' && method === 'GET') {
      res.writeHead(200);
      return res.end(JSON.stringify({ status: 'UP', service: 'oenexa-pay', timestamp: new Date().toISOString() }));
    }

    if (url === '/api/pay/outbox' && method === 'GET') {
      res.writeHead(200);
      return res.end(JSON.stringify({ success: true, data: pay.getOutbox() }));
    }

    if ((url === '/api/pay/config/currencies' || url === '/api/v1/pay/config/currencies') && method === 'GET') {
      const currencies = FiatCurrencyRegistry.getInstance();
      res.writeHead(200);
      return res.end(JSON.stringify({ success: true, data: currencies.getAll(), total: currencies.getTotalCount() }));
    }

    if (url.startsWith('/api/pay/intent/') && method === 'GET') {
      const rawIntentId = decodeURIComponent(url.replace('/api/pay/intent/', '').trim());
      const { intentId } = validateSettlePaymentInput({ intentId: rawIntentId });
      const intent = pay.getIntent(intentId);
      if (!intent) {
        res.writeHead(404);
        return res.end(JSON.stringify({ success: false, code: 'NOT_FOUND', error: `Payment intent '${intentId}' not found` }));
      }
      res.writeHead(200);
      return res.end(JSON.stringify({ success: true, data: intent }));
    }

    if (url === '/api/pay/intent' && method === 'POST') {
      const body = await parseJsonBody(req);
      const headerIdempotencyKey =
        typeof req.headers['idempotency-key'] === 'string'
          ? req.headers['idempotency-key']
          : undefined;
      const payload =
        typeof body === 'object' && body !== null && !Array.isArray(body)
          ? {
              ...body,
              idempotencyKey: body.idempotencyKey ?? headerIdempotencyKey,
            }
          : body;

      const result = pay.createIntent(payload);
      res.writeHead(201);
      return res.end(JSON.stringify({ success: true, data: result.intent, eventId: result.event.id }));
    }

    if (url === '/api/pay/settle' && method === 'POST') {
      const body = await parseJsonBody(req);
      const { intentId } = validateSettlePaymentInput(body);
      const result = pay.settlePayment(intentId);
      res.writeHead(200);
      return res.end(JSON.stringify({ success: true, data: result.settlement, eventId: result.event.id }));
    }

    if (url === '/api/pay/refund' && method === 'POST') {
      const body = await parseJsonBody(req);
      const payload =
        typeof body === 'object' && body !== null && !Array.isArray(body)
          ? {
              ...body,
              reason: body.reason ?? 'Merchant refund',
            }
          : body;

      const result = pay.refundPayment(payload);
      res.writeHead(200);
      return res.end(JSON.stringify({ success: true, data: result.refund, eventId: result.event.id }));
    }

    res.writeHead(404);
    return res.end(JSON.stringify({ success: false, code: 'NOT_FOUND', error: 'Endpoint Not Found' }));
  } catch (err: any) {
    if (err instanceof PaymentValidationError) {
      res.writeHead(err.statusCode);
      return res.end(
        JSON.stringify({
          success: false,
          code: err.code,
          error: err.message,
          issues: err.issues,
        })
      );
    }
    if (err instanceof IdempotencyConflictError) {
      res.writeHead(err.statusCode);
      return res.end(
        JSON.stringify({
          success: false,
          code: err.code,
          error: err.message,
        })
      );
    }
    if (
      err instanceof StripeWebhookVerificationError ||
      err instanceof ComplianceBlockedError ||
      err instanceof ComplianceUnavailableError
    ) {
      res.writeHead(err.statusCode);
      return res.end(
        JSON.stringify({
          success: false,
          code: err.code,
          error: err.message,
        })
      );
    }
    const status = typeof err?.message === 'string' && /not found/i.test(err.message) ? 404 : 400;
    res.writeHead(status);
    return res.end(JSON.stringify({ success: false, error: err.message || 'Payment processing error' }));
  }
});

if (process.env.NODE_ENV !== 'test') {
  server.listen(PORT, '0.0.0.0', () => {
    console.log(`[oenexa-pay] Payment Gateway & Rails Microservice listening on port ${PORT}`);
  });
}
