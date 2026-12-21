import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { calculateBpsFee, formatScaledDecimal, parseScaledDecimal } from '../ledger/exactDecimal.js';
import { DoubleEntryLedger, LedgerAccounts } from '../ledger/DoubleEntryLedger.js';
import { OnChainVerificationError, PaymentService } from '../service/PaymentService.js';
import { HttpOnxNodeRpcAdapter } from '../treasury/TreasuryDeliveryWorker.js';
import { server } from '../index.js';

const MERCHANT_ADDR = `0x${'22'.repeat(32)}`;
const PAYER_ADDR = `0x${'aa'.repeat(32)}`;
const GOOD_TX_HASH = `0x${'77'.repeat(32)}`;
const UNDERPAID_TX_HASH = `0x${'88'.repeat(32)}`;
const RPC_TOKEN = 'test_rpc_bearer_token_12345';

describe('Exact BigInt Decimal Arithmetic & oenexa-node Payment Verification Integration', () => {
  let rpcServer: http.Server;
  let rpcUrl: string;
  let payServerPort: number;
  let lastAuthHeader: string | undefined;

  beforeAll(async () => {
    // Real ephemeral HTTP server speaking oenexa-node's exact JSON-RPC 2.0 contract
    rpcServer = http.createServer((req, res) => {
      lastAuthHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined;
      let raw = '';
      req.on('data', (chunk) => (raw += chunk.toString()));
      req.on('end', () => {
        const body = JSON.parse(raw);
        res.setHeader('Content-Type', 'application/json');
        if (body.method === 'onxc_chainInfo') {
          res.writeHead(200);
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: {
                chain_id: 1,
                height: 1205,
                tip_hash: '0x' + 'ab'.repeat(32),
                peer_count: 5,
                mempool_len: 1,
                base_fee: 10,
                ticker: 'ONXC',
                version: '1.0.0',
              },
            })
          );
          return;
        }
        if (body.method === 'onxc_verifyPayment') {
          const arg = body.params[0];
          if (arg.tx_hash === GOOD_TX_HASH && arg.expected_to.toLowerCase() === MERCHANT_ADDR.toLowerCase()) {
            const minAmt = BigInt(arg.min_amount_nano);
            const actualAmt = 50_000_000_000n; // 50 ONXC
            const memoOk = !arg.expected_memo_utf8 || arg.expected_memo_utf8 === 'memo_ok';
            const verified = actualAmt >= minAmt && memoOk;
            res.writeHead(200);
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: body.id,
                result: {
                  verified,
                  finalized: true,
                  status: verified ? 'VERIFIED' : memoOk ? 'UNDERPAID' : 'MEMO_MISMATCH',
                  reason: verified ? undefined : 'payment mismatch',
                  tx_hash: GOOD_TX_HASH,
                  from: PAYER_ADDR,
                  to: MERCHANT_ADDR,
                  amount_nano_onxc: actualAmt.toString(),
                  amount_onxc: 50,
                  block_height: 1200,
                  block_hash: '0x' + 'cc'.repeat(32),
                  confirmations: 5,
                  memo_utf8: 'memo_ok',
                  timestamp: 1760000000,
                },
              })
            );
            return;
          }
          res.writeHead(200);
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: {
                verified: false,
                finalized: true,
                status: 'UNDERPAID',
                reason: 'received 1000000000 nano-ONXC, required at least 50000000000 nano-ONXC',
                tx_hash: arg.tx_hash,
                confirmations: 2,
              },
            })
          );
          return;
        }
        if (body.method === 'onxc_getAddressTransactions') {
          res.writeHead(200);
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: [
                {
                  hash: GOOD_TX_HASH,
                  direction: 'INBOUND',
                  status: '0x1',
                  from: PAYER_ADDR,
                  to: MERCHANT_ADDR,
                  amount_nano_onxc: '50000000000',
                  block_height: 1200,
                  confirmations: 5,
                  timestamp: 1760000000,
                  memo_utf8: 'memo_ok',
                },
              ],
            })
          );
          return;
        }
        res.writeHead(200);
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'not found' } }));
      });
    });

    await new Promise<void>((resolve) => {
      rpcServer.listen(0, '127.0.0.1', () => {
        const addr = rpcServer.address();
        if (typeof addr === 'object' && addr) {
          rpcUrl = `http://127.0.0.1:${addr.port}`;
        }
        resolve();
      });
    });

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (typeof addr === 'object' && addr) {
          payServerPort = addr.port;
        }
        resolve();
      });
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => rpcServer.close(() => resolve()));
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('computes exact BigInt decimals and basis-point fees with zero floating-point drift', () => {
    const gross = parseScaledDecimal('12345.6789', 4);
    expect(gross).toBe(123456789n);
    expect(formatScaledDecimal(gross, 4)).toBe('12345.6789');
    expect(parseScaledDecimal('50.0000', 9)).toBe(50_000_000_000n);
    expect(calculateBpsFee(parseScaledDecimal('50.0000', 4), 10n)).toBe(500n);
    expect(formatScaledDecimal(500n, 4)).toBe('0.0500');
  });

  it('verifies and settles ONXC_NATIVE intent against live oenexa-node RPC with Bearer auth and double-entry ledger', async () => {
    const ledger = new DoubleEntryLedger();
    const service = new PaymentService(ledger);
    const rpc = new HttpOnxNodeRpcAdapter(rpcUrl, RPC_TOKEN);

    const { intent } = service.createIntent({
      merchantId: 'mch_onxc_store',
      amount: '50.0000',
      currency: 'ONXC',
      rail: 'ONXC_NATIVE',
      payoutAddress: MERCHANT_ADDR,
      idempotencyKey: 'idemp_onchain_verify_001',
    });

    const instructions = service.getOnChainPaymentInstructions(intent.id);
    expect(instructions.amountNanoOnxc).toBe('50000000000');
    expect(instructions.recipientAddress).toBe(MERCHANT_ADDR);
    expect(instructions.paymentUri).toContain(`onxc:${MERCHANT_ADDR}?amount=50.0000`);

    // Underpaid tx fails closed with 422 OnChainVerificationError
    await expect(
      service.verifyAndSettleOnChain({ intentId: intent.id, txHash: UNDERPAID_TX_HASH }, rpc)
    ).rejects.toThrow(OnChainVerificationError);
    expect(service.getIntent(intent.id)?.status).toBe('PENDING');

    // Verified finalized tx settles cleanly and posts balanced double-entry journal
    const settled = await service.verifyAndSettleOnChain({ intentId: intent.id, txHash: GOOD_TX_HASH }, rpc);
    expect(lastAuthHeader).toBe(`Bearer ${RPC_TOKEN}`);
    expect(settled.settlement.verifiedOnChain).toBe(true);
    expect(settled.settlement.txReference).toBe(GOOD_TX_HASH);
    expect(settled.settlement.blockHeight).toBe(1200);
    expect(settled.settlement.confirmations).toBe(5);
    expect(settled.settlement.feeAmount).toBe('0.0500');
    expect(settled.settlement.netAmount).toBe('49.9500');
    expect(ledger.getAccountBalance(LedgerAccounts.ONXC_HOT_TREASURY, 'ONXC')).toBe(500_000n);
    expect(ledger.getAccountBalance(LedgerAccounts.ONRAMP_FEE_REVENUE, 'ONXC')).toBe(-500n);

    // Address history & chain info helpers work against live RPC
    const chainInfo = await rpc.getChainInfo();
    expect(chainInfo.height).toBe(1205);
    const txs = await rpc.getAddressTransactions(MERCHANT_ADDR, 10);
    expect(txs).toHaveLength(1);
    expect(txs[0].amountNanoOnxc).toBe(50_000_000_000n);
  });

  it('serves CORS preflight, v1 pay intent listing, instructions, settlements, and onramp order listing over HTTP', async () => {
    const base = `http://127.0.0.1:${payServerPort}`;

    const optRes = await fetch(`${base}/api/v1/pay/intents`, {
      method: 'OPTIONS',
      headers: { Origin: 'http://localhost:5173' },
    });
    expect(optRes.status).toBe(204);
    expect(optRes.headers.get('access-control-allow-origin')).toBe('http://localhost:5173');

    const createdRes = await fetch(`${base}/api/v1/pay/intents`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'http://localhost:5173' },
      body: JSON.stringify({
        merchantId: 'mch_v1_http',
        amount: '20.0000',
        currency: 'ONXC',
        rail: 'ONXC_NATIVE',
        payoutAddress: MERCHANT_ADDR,
        idempotencyKey: 'idemp_v1_http_001',
      }),
    });
    expect(createdRes.status).toBe(201);
    const createdJson = (await createdRes.json()) as any;
    const intentId = createdJson.data.id;

    const instrRes = await fetch(`${base}/api/v1/pay/intents/${intentId}/instructions`);
    expect(instrRes.status).toBe(200);
    const instrJson = (await instrRes.json()) as any;
    expect(instrJson.data.amountNanoOnxc).toBe('20000000000');

    const listRes = await fetch(`${base}/api/v1/pay/intents?merchantId=mch_v1_http`);
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as any;
    expect(listJson.total).toBeGreaterThanOrEqual(1);

    const confirmRes = await fetch(`${base}/api/v1/pay/intents/${intentId}/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(confirmRes.status).toBe(200);

    const settlementsRes = await fetch(`${base}/api/v1/pay/settlements?merchantId=mch_v1_http`);
    expect(settlementsRes.status).toBe(200);
    const settlementsJson = (await settlementsRes.json()) as any;
    expect(settlementsJson.total).toBeGreaterThanOrEqual(1);

    const ordersRes = await fetch(`${base}/api/v1/onramp/orders?limit=10`);
    expect(ordersRes.status).toBe(200);
    const ordersJson = (await ordersRes.json()) as any;
    expect(Array.isArray(ordersJson.data)).toBe(true);
  });
});
