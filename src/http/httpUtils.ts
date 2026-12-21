import http from 'node:http';
import { AdminAuthError } from '../config/FeeScheduleManager.js';
import { IdempotencyConflictError, PaymentValidationError } from '../validation/paymentValidator.js';
import { StripeWebhookVerificationError } from '../adapters/StripeCardAdapter.js';
import { SepaWebhookVerificationError } from '../rails/SepaInstantService.js';
import { ComplianceBlockedError, ComplianceUnavailableError } from '../compliance/ComplianceGate.js';
import { RailDisabledError } from '../service/OnRampService.js';
import { OnChainVerificationError } from '../service/PaymentService.js';
import { QuantumAuthError } from '../auth/pqCryptoEngine.js';

const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX_WRITES = Number(process.env.PAY_RATE_LIMIT_MAX || 60);
const writeBuckets = new Map<string, number[]>();

export const metricsCounters = {
  requestsTotal: 0,
  validationErrorsTotal: 0,
  webhooksTotal: 0,
  rateLimitedTotal: 0,
};

export function applySecurityAndCorsHeaders(req: http.IncomingMessage, res: http.ServerResponse): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cache-Control', 'no-store');

  const origin = typeof req.headers.origin === 'string' ? req.headers.origin : '';
  const configured = (process.env.CORS_ALLOWED_ORIGINS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  if (configured.length === 0) {
    res.setHeader('Access-Control-Allow-Origin', origin || '*');
    if (origin) res.setHeader('Access-Control-Allow-Credentials', 'true');
  } else if (configured.includes('*') || (origin && configured.includes(origin))) {
    res.setHeader('Access-Control-Allow-Origin', origin || '*');
    if (origin) res.setHeader('Access-Control-Allow-Credentials', 'true');
  }
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, Authorization, Idempotency-Key, X-Admin-Token, Stripe-Signature, X-Sepa-Signature'
  );
  res.setHeader('Access-Control-Max-Age', '600');
}

export function checkWriteRateLimit(req: http.IncomingMessage): boolean {
  if (process.env.NODE_ENV === 'test') return true;
  const ip =
    (typeof req.headers['x-forwarded-for'] === 'string'
      ? req.headers['x-forwarded-for'].split(',')[0].trim()
      : req.socket.remoteAddress) || 'unknown';
  const now = Date.now();
  const timestamps = (writeBuckets.get(ip) ?? []).filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
  if (timestamps.length >= RATE_LIMIT_MAX_WRITES) {
    writeBuckets.set(ip, timestamps);
    return false;
  }
  timestamps.push(now);
  writeBuckets.set(ip, timestamps);
  return true;
}

export function serializeBigIntJson(value: unknown): string {
  return JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
}

export function sendJson(res: http.ServerResponse, statusCode: number, payload: unknown): void {
  res.setHeader('Content-Type', 'application/json');
  res.writeHead(statusCode);
  res.end(serializeBigIntJson(payload));
}

export function readRawBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk.toString();
      if (body.length > 1e6) {
        req.destroy();
        reject(new Error('Payload too large'));
      }
    });
    req.on('end', () => resolve(body));
    req.on('error', reject);
  });
}

export async function parseJsonBody(req: http.IncomingMessage): Promise<any> {
  const body = await readRawBody(req);
  if (!body.trim()) return {};
  try {
    return JSON.parse(body);
  } catch {
    throw new Error('Malformed JSON payload');
  }
}

export function renderPrometheusMetrics(journalCount: number): string {
  return [
    '# HELP oenexa_pay_up Service liveness indicator',
    '# TYPE oenexa_pay_up gauge',
    'oenexa_pay_up 1',
    '# HELP oenexa_pay_requests_total Total HTTP requests handled',
    '# TYPE oenexa_pay_requests_total counter',
    `oenexa_pay_requests_total ${metricsCounters.requestsTotal}`,
    '# HELP oenexa_pay_validation_errors_total Total validation errors rejected',
    '# TYPE oenexa_pay_validation_errors_total counter',
    `oenexa_pay_validation_errors_total ${metricsCounters.validationErrorsTotal}`,
    '# HELP oenexa_pay_webhooks_total Total provider webhooks processed',
    '# TYPE oenexa_pay_webhooks_total counter',
    `oenexa_pay_webhooks_total ${metricsCounters.webhooksTotal}`,
    '# HELP oenexa_pay_rate_limited_total Total write requests rate-limited',
    '# TYPE oenexa_pay_rate_limited_total counter',
    `oenexa_pay_rate_limited_total ${metricsCounters.rateLimitedTotal}`,
    '# HELP oenexa_pay_ledger_journals_total Total in-process double-entry journals posted',
    '# TYPE oenexa_pay_ledger_journals_total gauge',
    `oenexa_pay_ledger_journals_total ${journalCount}`,
    '',
  ].join('\n');
}

export function sendErrorResponse(res: http.ServerResponse, err: any): void {
  if (err instanceof PaymentValidationError) {
    metricsCounters.validationErrorsTotal += 1;
    return sendJson(res, err.statusCode, {
      success: false,
      code: err.code,
      error: err.message,
      issues: err.issues,
    });
  }
  if (err instanceof IdempotencyConflictError) {
    return sendJson(res, err.statusCode, {
      success: false,
      code: err.code,
      error: err.message,
    });
  }
  if (err instanceof OnChainVerificationError) {
    return sendJson(res, err.statusCode, {
      success: false,
      code: err.code,
      error: err.message,
      ...(err.verification ? { verification: err.verification } : {}),
    });
  }
  if (
    err instanceof StripeWebhookVerificationError ||
    err instanceof SepaWebhookVerificationError ||
    err instanceof ComplianceBlockedError ||
    err instanceof ComplianceUnavailableError ||
    err instanceof RailDisabledError ||
    err instanceof AdminAuthError ||
    err instanceof QuantumAuthError
  ) {
    return sendJson(res, err.statusCode, {
      success: false,
      code: err.code,
      error: err.message,
    });
  }
  const status = typeof err?.message === 'string' && /not found/i.test(err.message) ? 404 : 400;
  sendJson(res, status, { success: false, error: err?.message || 'Payment processing error' });
}
