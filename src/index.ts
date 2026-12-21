import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

if (process.env.NODE_ENV !== 'test') {
  const localEnvPath = path.resolve(process.cwd(), '.env');
  if (fs.existsSync(localEnvPath) && typeof process.loadEnvFile === 'function') {
    process.loadEnvFile(localEnvPath);
  }
}
import { PaymentService } from './service/PaymentService.js';
import { MerchantSettlementLedgerBridge } from './service/MerchantSettlementLedgerBridge.js';
import { StripeCardAdapter } from './adapters/StripeCardAdapter.js';
import { ComplianceGate, type KycProfileProvider } from './compliance/ComplianceGate.js';
import { HttpKycProfileProvider } from './compliance/HttpKycProfileProvider.js';
import { DoubleEntryLedger } from './ledger/DoubleEntryLedger.js';
import { SepaInstantService } from './rails/SepaInstantService.js';
import {
  HttpOnxNodeRpcAdapter,
  TreasuryDeliveryWorker,
  type TreasurySigner,
} from './treasury/TreasuryDeliveryWorker.js';
import { HttpVaultTreasurySigner } from './treasury/HttpVaultTreasurySigner.js';
import { OnRampService } from './service/OnRampService.js';
import { PostgresOnRampRepository } from './db/PostgresOnRampRepository.js';
import {
  applySecurityAndCorsHeaders,
  checkWriteRateLimit,
  metricsCounters,
  renderPrometheusMetrics,
  sendErrorResponse,
  sendJson,
} from './http/httpUtils.js';
import { handleOnRampRoute } from './http/onrampRoutes.js';
import { handlePaymentRoute } from './http/paymentRoutes.js';
import { handleAuthRoute } from './http/authRoutes.js';
import { QuantumAuthService } from './auth/QuantumAuthService.js';
import { PostgresQuantumAuthRepository } from './auth/QuantumAuthRepository.js';

export * from './db/PostgresOnRampRepository.js';
export * from './compliance/HttpKycProfileProvider.js';
export * from './treasury/HttpVaultTreasurySigner.js';
export * from './service/OutboxRelayWorker.js';
export * from './domain/types.js';
export * from './domain/events.js';
export * from './service/PaymentService.js';
export * from './service/MerchantSettlementLedgerBridge.js';
export * from './service/Iso20022MessageService.js';
export * from './registry/FiatCurrencyRegistry.js';
export * from './validation/paymentValidator.js';
export * from './ledger/DoubleEntryLedger.js';
export * from './ledger/exactDecimal.js';
export * from './adapters/StripeCardAdapter.js';
export * from './compliance/ComplianceGate.js';
export * from './rails/SepaInstantService.js';
export * from './treasury/TreasuryDeliveryWorker.js';
export * from './service/OnRampService.js';
export * from './config/FeeScheduleManager.js';

export const pay = new PaymentService();
export const settlementBridge = new MerchantSettlementLedgerBridge();
export const onRampLedger = new DoubleEntryLedger();
export const onRampPersistence = process.env.DATABASE_URL
  ? new PostgresOnRampRepository(process.env.DATABASE_URL)
  : undefined;

const defaultKycProvider: KycProfileProvider = {
  async getProfile(userId: string) {
    if (process.env.ONRAMP_SANDBOX_AUTO_KYC === 'true') {
      return {
        userId,
        kycStatus: 'VERIFIED',
        tier: 'TIER_1',
        sanctioned: false,
        dailySpentMinor: 0n,
        monthlySpentMinor: 0n,
      };
    }
    return null;
  },
  async isAddressSanctioned() {
    return false;
  },
};

const failClosedSigner: TreasurySigner = {
  getTreasuryAddress() {
    return process.env.ONX_TREASURY_ADDRESS || '0x0000000000000000000000000000000000000000';
  },
  async signTransfer() {
    throw new Error('VAULT_SIGNER_NOT_CONFIGURED: Treasury ML-DSA-65 signer is fail-closed.');
  },
};

const activeKycProvider: KycProfileProvider = process.env.KYC_SERVICE_URL
  ? new HttpKycProfileProvider({
      baseUrl: process.env.KYC_SERVICE_URL,
      apiToken: process.env.KYC_SERVICE_TOKEN,
    })
  : defaultKycProvider;

const activeSigner: TreasurySigner =
  process.env.VAULT_SIGNER_URL && process.env.VAULT_SIGNER_TOKEN && process.env.ONX_TREASURY_ADDRESS
    ? new HttpVaultTreasurySigner({
        signerUrl: process.env.VAULT_SIGNER_URL,
        treasuryAddress: process.env.ONX_TREASURY_ADDRESS,
        authToken: process.env.VAULT_SIGNER_TOKEN,
      })
    : failClosedSigner;

export const onxNodeRpc = new HttpOnxNodeRpcAdapter();

export const quantumAuth = new QuantumAuthService({
  repository: process.env.DATABASE_URL
    ? new PostgresQuantumAuthRepository(process.env.DATABASE_URL)
    : undefined,
});

export const onRamp = new OnRampService({
  ledger: onRampLedger,
  complianceGate: new ComplianceGate(activeKycProvider),
  cardAdapter: new StripeCardAdapter(),
  sepaService: new SepaInstantService(),
  treasuryWorker: new TreasuryDeliveryWorker({
    signer: activeSigner,
    rpc: onxNodeRpc,
  }),
  persistence: onRampPersistence,
});

const PORT = Number(process.env.PORT) || 8086;

export const server = http.createServer(async (req, res) => {
  applySecurityAndCorsHeaders(req, res);

  const url = req.url || '';
  const method = req.method || 'GET';

  if (method === 'OPTIONS') {
    res.writeHead(204);
    return res.end();
  }

  metricsCounters.requestsTotal += 1;

  try {
    if (url === '/metrics' && method === 'GET') {
      res.setHeader('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
      res.writeHead(200);
      return res.end(renderPrometheusMetrics(onRampLedger.getJournalCount() + pay.getLedger().getJournalCount()));
    }

    if (
      method === 'POST' &&
      (url === '/api/v1/onramp/orders' ||
        url === '/api/pay/intent' ||
        url === '/api/v1/pay/intents' ||
        url === '/api/v1/auth/register' ||
        url === '/api/v1/auth/login' ||
        url === '/api/v1/auth/pq/verify') &&
      !checkWriteRateLimit(req)
    ) {
      metricsCounters.rateLimitedTotal += 1;
      res.setHeader('Retry-After', '60');
      return sendJson(res, 429, {
        success: false,
        code: 'RATE_LIMIT_EXCEEDED',
        error: 'Too many payment requests; please retry shortly.',
      });
    }

    if (
      (url === '/health' || url === '/api/v1/pay/health' || url === '/api/health/live' || url === '/api/health/ready') &&
      method === 'GET'
    ) {
      const dbHealthy = onRampPersistence ? await onRampPersistence.isConnected() : null;
      return sendJson(res, 200, {
        status: 'UP',
        service: 'oenexa-pay',
        database: dbHealthy === null ? 'memory' : dbHealthy ? 'connected' : 'degraded',
        stripeConfigured: Boolean(process.env.STRIPE_SECRET_KEY),
        treasuryAutoDelivery: process.env.TREASURY_AUTODELIVERY_ENABLED === 'true',
        onxNodeRpcUrl: onxNodeRpc.getRpcUrl(),
        timestamp: new Date().toISOString(),
      });
    }

    if (
      await handleOnRampRoute(req, res, url, method, {
        onRamp,
        onRampLedger,
        onRampPersistence,
        activeSigner,
        onxNodeRpc,
      })
    ) {
      return;
    }

    if (await handleAuthRoute(req, res, url, method, { quantumAuth })) {
      return;
    }

    if (await handlePaymentRoute(req, res, url, method, { pay, onxNodeRpc })) {
      return;
    }

    sendJson(res, 404, { success: false, code: 'NOT_FOUND', error: 'Endpoint Not Found' });
  } catch (err: any) {
    sendErrorResponse(res, err);
  }
});

if (process.env.NODE_ENV !== 'test') {
  server.listen(PORT, '0.0.0.0', () => {
    console.log(`[oenexa-pay] Payment Gateway & Rails Microservice listening on port ${PORT}`);
  });
}
