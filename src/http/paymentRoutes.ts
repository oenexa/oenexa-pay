import http from 'node:http';
import { FiatCurrencyRegistry } from '../registry/FiatCurrencyRegistry.js';
import type { PaymentService } from '../service/PaymentService.js';
import type { HttpOnxNodeRpcAdapter } from '../treasury/TreasuryDeliveryWorker.js';
import { validateSettlePaymentInput } from '../validation/paymentValidator.js';
import { parseJsonBody, sendJson } from './httpUtils.js';

export interface PaymentRouteDeps {
  pay: PaymentService;
  onxNodeRpc: HttpOnxNodeRpcAdapter;
}

export async function handlePaymentRoute(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: string,
  method: string,
  deps: PaymentRouteDeps
): Promise<boolean> {
  const { pay, onxNodeRpc } = deps;
  const parsedUrl = new URL(url, 'http://localhost');
  const pathname = parsedUrl.pathname;

  if (pathname === '/api/pay/outbox' && method === 'GET') {
    sendJson(res, 200, { success: true, data: pay.getOutbox() });
    return true;
  }

  if ((pathname === '/api/pay/config/currencies' || pathname === '/api/v1/pay/config/currencies') && method === 'GET') {
    const currencies = FiatCurrencyRegistry.getInstance();
    sendJson(res, 200, { success: true, data: currencies.getAll(), total: currencies.getTotalCount() });
    return true;
  }

  if (pathname === '/api/v1/pay/node-status' && method === 'GET') {
    try {
      const info = await onxNodeRpc.getChainInfo();
      sendJson(res, 200, {
        success: true,
        data: { online: true, rpcUrl: onxNodeRpc.getRpcUrl(), ...info },
      });
    } catch (err: any) {
      sendJson(res, 200, {
        success: true,
        data: {
          online: false,
          rpcUrl: onxNodeRpc.getRpcUrl(),
          error: err?.message || 'oenexa-node unreachable',
        },
      });
    }
    return true;
  }

  if ((pathname === '/api/pay/intents' || pathname === '/api/v1/pay/intents') && method === 'GET') {
    const merchantId = parsedUrl.searchParams.get('merchantId') || undefined;
    const intents = pay.listIntents(merchantId);
    sendJson(res, 200, { success: true, data: intents, total: intents.length });
    return true;
  }

  if ((pathname === '/api/pay/settlements' || pathname === '/api/v1/pay/settlements') && method === 'GET') {
    const merchantId = parsedUrl.searchParams.get('merchantId') || undefined;
    const settlements = pay.listSettlements(merchantId);
    sendJson(res, 200, { success: true, data: settlements, total: settlements.length });
    return true;
  }

  const instrMatch = /^\/api(?:\/v1)?\/pay\/intents?\/([^/]+)\/instructions$/.exec(pathname);
  if (instrMatch && method === 'GET') {
    const intentId = decodeURIComponent(instrMatch[1]).trim();
    const instructions = pay.getOnChainPaymentInstructions(intentId);
    sendJson(res, 200, { success: true, data: instructions });
    return true;
  }

  const verifyMatch = /^\/api(?:\/v1)?\/pay\/intents?\/([^/]+)\/verify-onchain$/.exec(pathname);
  if (verifyMatch && method === 'POST') {
    const intentId = decodeURIComponent(verifyMatch[1]).trim();
    const body = await parseJsonBody(req);
    const result = await pay.verifyAndSettleOnChain(
      {
        intentId,
        txHash: String(body?.txHash ?? ''),
        minConfirmations: body?.minConfirmations !== undefined ? Number(body.minConfirmations) : undefined,
        requireMemo: typeof body?.requireMemo === 'boolean' ? body.requireMemo : undefined,
      },
      onxNodeRpc
    );
    sendJson(res, 200, {
      success: true,
      data: result.settlement,
      verification: result.verification,
      eventId: result.event.id,
    });
    return true;
  }

  const confirmMatch = /^\/api\/v1\/pay\/intents\/([^/]+)\/confirm$/.exec(pathname);
  if (confirmMatch && method === 'POST') {
    const intentId = decodeURIComponent(confirmMatch[1]).trim();
    const body = await parseJsonBody(req);
    if (typeof body?.txHash === 'string' && body.txHash.trim() !== '') {
      const result = await pay.verifyAndSettleOnChain(
        {
          intentId,
          txHash: body.txHash.trim(),
          minConfirmations: body?.minConfirmations !== undefined ? Number(body.minConfirmations) : undefined,
          requireMemo: typeof body?.requireMemo === 'boolean' ? body.requireMemo : undefined,
        },
        onxNodeRpc
      );
      sendJson(res, 200, {
        success: true,
        data: result.settlement,
        verification: result.verification,
        eventId: result.event.id,
      });
      return true;
    }
    const result = pay.settlePayment(intentId);
    sendJson(res, 200, { success: true, data: result.settlement, eventId: result.event.id });
    return true;
  }

  const singleIntentMatch = /^\/api(?:\/v1)?\/pay\/intents?\/([^/]+)$/.exec(pathname);
  if (singleIntentMatch && method === 'GET') {
    const rawIntentId = decodeURIComponent(singleIntentMatch[1]).trim();
    const { intentId } = validateSettlePaymentInput({ intentId: rawIntentId });
    const intent = pay.getIntent(intentId);
    if (!intent) {
      sendJson(res, 404, { success: false, code: 'NOT_FOUND', error: `Payment intent '${intentId}' not found` });
      return true;
    }
    sendJson(res, 200, {
      success: true,
      data: intent,
      settlement: pay.getSettlementByIntent(intentId) ?? null,
      refunds: pay.getRefundsByIntent(intentId),
    });
    return true;
  }

  if ((pathname === '/api/pay/intent' || pathname === '/api/v1/pay/intents') && method === 'POST') {
    const body = await parseJsonBody(req);
    const headerIdempotencyKey =
      typeof req.headers['idempotency-key'] === 'string' ? req.headers['idempotency-key'] : undefined;
    const payload =
      typeof body === 'object' && body !== null && !Array.isArray(body)
        ? { ...body, idempotencyKey: body.idempotencyKey ?? headerIdempotencyKey }
        : body;

    const result = pay.createIntent(payload);
    sendJson(res, 201, { success: true, data: result.intent, eventId: result.event.id });
    return true;
  }

  if (pathname === '/api/pay/settle' && method === 'POST') {
    const body = await parseJsonBody(req);
    const { intentId } = validateSettlePaymentInput(body);
    if (typeof body?.txHash === 'string' && body.txHash.trim() !== '') {
      const result = await pay.verifyAndSettleOnChain(
        {
          intentId,
          txHash: body.txHash.trim(),
          minConfirmations: body?.minConfirmations !== undefined ? Number(body.minConfirmations) : undefined,
          requireMemo: typeof body?.requireMemo === 'boolean' ? body.requireMemo : undefined,
        },
        onxNodeRpc
      );
      sendJson(res, 200, {
        success: true,
        data: result.settlement,
        verification: result.verification,
        eventId: result.event.id,
      });
      return true;
    }
    const result = pay.settlePayment(intentId);
    sendJson(res, 200, { success: true, data: result.settlement, eventId: result.event.id });
    return true;
  }

  if ((pathname === '/api/pay/refund' || pathname === '/api/v1/pay/refunds') && method === 'POST') {
    const body = await parseJsonBody(req);
    const payload =
      typeof body === 'object' && body !== null && !Array.isArray(body)
        ? { ...body, reason: body.reason ?? 'Merchant refund' }
        : body;

    const result = pay.refundPayment(payload);
    sendJson(res, 200, { success: true, data: result.refund, eventId: result.event.id });
    return true;
  }

  return false;
}
