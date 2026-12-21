import http from 'node:http';
import { verifyAdminToken } from '../config/FeeScheduleManager.js';
import { LedgerAccounts, type DoubleEntryLedger } from '../ledger/DoubleEntryLedger.js';
import { verifySepaWebhookSignature } from '../rails/SepaInstantService.js';
import type { OnRampOrderStatus, OnRampService } from '../service/OnRampService.js';
import type { OnRampPersistencePort } from '../db/PostgresOnRampRepository.js';
import type { HttpOnxNodeRpcAdapter, TreasurySigner } from '../treasury/TreasuryDeliveryWorker.js';
import { metricsCounters, parseJsonBody, readRawBody, sendJson } from './httpUtils.js';

export interface OnRampRouteDeps {
  onRamp: OnRampService;
  onRampLedger: DoubleEntryLedger;
  onRampPersistence?: OnRampPersistencePort;
  activeSigner: TreasurySigner;
  onxNodeRpc: HttpOnxNodeRpcAdapter;
}

export async function handleOnRampRoute(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: string,
  method: string,
  deps: OnRampRouteDeps
): Promise<boolean> {
  const { onRamp, onRampLedger, onRampPersistence, activeSigner, onxNodeRpc } = deps;
  const parsedUrl = new URL(url, 'http://localhost');
  const pathname = parsedUrl.pathname;

  if (pathname === '/api/v1/onramp/fees' && method === 'GET') {
    sendJson(res, 200, { success: true, data: onRamp.getFeeSchedule() });
    return true;
  }

  if (pathname === '/api/v1/onramp/admin/fees' && method === 'GET') {
    const token = typeof req.headers['x-admin-token'] === 'string' ? req.headers['x-admin-token'] : undefined;
    verifyAdminToken(token);
    sendJson(res, 200, {
      success: true,
      data: { schedule: onRamp.getFeeSchedule(), auditLog: onRamp.getFeeAuditLog() },
    });
    return true;
  }

  if (pathname === '/api/v1/onramp/admin/fees' && method === 'PUT') {
    const token = typeof req.headers['x-admin-token'] === 'string' ? req.headers['x-admin-token'] : undefined;
    verifyAdminToken(token);
    const body = await parseJsonBody(req);
    sendJson(res, 200, { success: true, data: onRamp.setAdminFeeOverride(body) });
    return true;
  }

  if (pathname === '/api/v1/onramp/admin/fees' && method === 'DELETE') {
    const token = typeof req.headers['x-admin-token'] === 'string' ? req.headers['x-admin-token'] : undefined;
    verifyAdminToken(token);
    sendJson(res, 200, { success: true, data: onRamp.clearAdminFeeOverride('admin', 'Admin manual reset') });
    return true;
  }

  if (pathname === '/api/v1/onramp/admin/sepa/settle' && method === 'POST') {
    const token = typeof req.headers['x-admin-token'] === 'string' ? req.headers['x-admin-token'] : undefined;
    verifyAdminToken(token);
    const body = await parseJsonBody(req);
    if (typeof body !== 'object' || body === null || !body.reference || !body.debtorIban) {
      sendJson(res, 400, {
        success: false,
        code: 'VALIDATION_ERROR',
        error: 'reference, debtorIban, debtorName, debtorBic, and amountMinor are required.',
      });
      return true;
    }
    const result = await onRamp.handleSepaInbound({
      providerEventId:
        typeof body.providerEventId === 'string' && body.providerEventId.trim()
          ? body.providerEventId.trim()
          : `admin-sepa-${Date.now()}`,
      reference: String(body.reference),
      amountMinor: BigInt(String(body.amountMinor ?? '0')),
      currency: String(body.currency ?? 'EUR'),
      debtorName: String(body.debtorName ?? 'SEPA SENDER'),
      debtorIban: String(body.debtorIban),
      debtorBic: String(body.debtorBic ?? 'NOTPROVIDED'),
    });
    sendJson(res, 200, { success: true, ...result });
    return true;
  }

  if (pathname === '/api/v1/onramp/quote' && method === 'GET') {
    const rail = (parsedUrl.searchParams.get('rail') || 'CARD') as 'CARD' | 'SEPA_INSTANT';
    const fiatAmount = parsedUrl.searchParams.get('fiatAmount') || '';
    const fiatCurrency = parsedUrl.searchParams.get('fiatCurrency') || 'EUR';
    sendJson(res, 200, { success: true, data: onRamp.computeQuote({ rail, fiatAmount, fiatCurrency }) });
    return true;
  }

  if (pathname === '/api/v1/onramp/orders' && method === 'GET') {
    const userId = parsedUrl.searchParams.get('userId') || undefined;
    const status = (parsedUrl.searchParams.get('status') || undefined) as OnRampOrderStatus | undefined;
    const limitParam = parsedUrl.searchParams.get('limit');
    const limit = limitParam ? Number.parseInt(limitParam, 10) : 50;
    const orders = await onRamp.listOrders({
      userId,
      status,
      limit: Number.isFinite(limit) ? limit : 50,
    });
    sendJson(res, 200, { success: true, data: orders, total: orders.length });
    return true;
  }

  if (pathname === '/api/v1/onramp/orders' && method === 'POST') {
    const body = await parseJsonBody(req);
    const headerIdemp =
      typeof req.headers['idempotency-key'] === 'string' ? req.headers['idempotency-key'] : undefined;
    const payload =
      typeof body === 'object' && body !== null && !Array.isArray(body)
        ? { ...body, idempotencyKey: body.idempotencyKey ?? headerIdemp }
        : body;
    const order = await onRamp.createOrder(payload);
    sendJson(res, 201, { success: true, data: order });
    return true;
  }

  if (pathname === '/api/v1/onramp/reconciliation' && method === 'GET') {
    const treasuryAddress = activeSigner.getTreasuryAddress();
    const [sepaEurMinor, stripeEurMinor, feeEurMinor, ledgerOnxcNano, onChainBalanceNano] = await Promise.all([
      onRampPersistence
        ? onRampPersistence.getLedgerBalanceByAccount(LedgerAccounts.FIAT_SEPA_CLEARING, 'EUR')
        : Promise.resolve(onRampLedger.getAccountBalance(LedgerAccounts.FIAT_SEPA_CLEARING, 'EUR')),
      onRampPersistence
        ? onRampPersistence.getLedgerBalanceByAccount(LedgerAccounts.FIAT_STRIPE_RECEIVABLE, 'EUR')
        : Promise.resolve(onRampLedger.getAccountBalance(LedgerAccounts.FIAT_STRIPE_RECEIVABLE, 'EUR')),
      onRampPersistence
        ? onRampPersistence.getLedgerBalanceByAccount(LedgerAccounts.ONRAMP_FEE_REVENUE, 'EUR')
        : Promise.resolve(onRampLedger.getAccountBalance(LedgerAccounts.ONRAMP_FEE_REVENUE, 'EUR')),
      onRampPersistence
        ? onRampPersistence.getLedgerBalanceByAccount(LedgerAccounts.ONXC_HOT_TREASURY, 'ONXC')
        : Promise.resolve(onRampLedger.getAccountBalance(LedgerAccounts.ONXC_HOT_TREASURY, 'ONXC')),
      onxNodeRpc.getBalanceNano(treasuryAddress).catch(() => null),
    ]);

    sendJson(res, 200, {
      success: true,
      data: {
        database: onRampPersistence ? 'postgres' : 'memory',
        kycProvider: process.env.KYC_SERVICE_URL ? 'http-kyc-service' : 'fail-closed-default',
        vaultSignerConfigured: Boolean(
          process.env.VAULT_SIGNER_URL && process.env.VAULT_SIGNER_TOKEN && process.env.ONX_TREASURY_ADDRESS
        ),
        stripeConfigured: Boolean(process.env.STRIPE_SECRET_KEY),
        treasuryAutoDeliveryEnabled: process.env.TREASURY_AUTODELIVERY_ENABLED === 'true',
        ledgerBalances: {
          sepaClearingEurMinor: sepaEurMinor,
          stripeReceivableEurMinor: stripeEurMinor,
          feeRevenueEurMinor: feeEurMinor,
          hotTreasuryOnxcNetNano: ledgerOnxcNano,
        },
        onChainTreasury: {
          address: treasuryAddress,
          balanceNanoOnxc: onChainBalanceNano,
        },
        checkedAt: new Date().toISOString(),
      },
    });
    return true;
  }

  if (pathname.startsWith('/api/v1/onramp/orders/') && pathname.endsWith('/sepa') && method === 'GET') {
    const orderId = decodeURIComponent(pathname.replace('/api/v1/onramp/orders/', '').replace(/\/sepa$/, '').trim());
    const details = await onRamp.getSepaOrderDetails(orderId);
    if (!details) {
      sendJson(res, 404, { success: false, code: 'NOT_FOUND', error: `SEPA order '${orderId}' not found` });
      return true;
    }
    sendJson(res, 200, { success: true, data: details });
    return true;
  }

  if (pathname.startsWith('/api/v1/onramp/orders/') && method === 'GET') {
    const orderId = decodeURIComponent(pathname.replace('/api/v1/onramp/orders/', '').trim());
    const order = await onRamp.findOrderDurable(orderId);
    if (!order) {
      sendJson(res, 404, { success: false, code: 'NOT_FOUND', error: `Order '${orderId}' not found` });
      return true;
    }
    sendJson(res, 200, { success: true, data: order });
    return true;
  }

  if (pathname === '/api/v1/onramp/reconciliation/camt053' && method === 'POST') {
    const rawXml = await readRawBody(req);
    if (!rawXml.trim().startsWith('<')) {
      sendJson(res, 400, {
        success: false,
        code: 'VALIDATION_ERROR',
        error: 'Expected ISO 20022 camt.053 XML payload.',
      });
      return true;
    }
    const report = await onRamp.reconcileCamt053Statement(rawXml);
    sendJson(res, 200, { success: true, data: report });
    return true;
  }

  if (pathname === '/api/v1/webhooks/stripe' && method === 'POST') {
    metricsCounters.webhooksTotal += 1;
    const rawBody = await readRawBody(req);
    const sig = typeof req.headers['stripe-signature'] === 'string' ? req.headers['stripe-signature'] : undefined;
    const result = await onRamp.handleStripeWebhook(rawBody, sig);
    sendJson(res, 200, { success: true, ...result });
    return true;
  }

  if (pathname === '/api/v1/webhooks/sepa' && method === 'POST') {
    metricsCounters.webhooksTotal += 1;
    const rawBody = await readRawBody(req);
    const sig = typeof req.headers['x-sepa-signature'] === 'string' ? req.headers['x-sepa-signature'] : undefined;
    verifySepaWebhookSignature(rawBody, sig, process.env.SEPA_WEBHOOK_SECRET ?? '');
    const body = rawBody.trim() ? JSON.parse(rawBody) : {};
    if (typeof body !== 'object' || body === null || !body.providerEventId || !body.reference) {
      sendJson(res, 400, { success: false, code: 'VALIDATION_ERROR', error: 'Invalid SEPA webhook payload' });
      return true;
    }
    const result = await onRamp.handleSepaInbound({
      ...body,
      amountMinor: BigInt(String(body.amountMinor ?? '0')),
    });
    sendJson(res, 200, { success: true, ...result });
    return true;
  }

  return false;
}
