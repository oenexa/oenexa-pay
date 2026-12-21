# OENEXA Pay Service (`oenexa-pay`)

> **Tri-Rail Merchant Payment Gateway, ONXC Fiat On-Ramp & ISO 20022 SEPA Instant Settlement Service**  
> Governed by the OENEXA FinTech Architecture & Payments Engineering Organizations.

## 1. Domain Ownership
This repository authoritatively owns the **Payment & Merchant Settlement Domain**:
- **Owned Data**: Payment Intents, On-Ramp Orders, Double-Entry Ledger Journals & Postings, Merchant Settlement Records, Payment Webhooks, Outbox CloudEvents, Fee Schedule Overrides.
- **Owned APIs**:
  - Merchant Gateway: `POST /api/v1/pay/intents` (`/api/pay/intent`), `GET /api/v1/pay/intents`, `GET /api/v1/pay/intents/:id/instructions`, `POST /api/v1/pay/intents/:id/verify-onchain`, `POST /api/v1/pay/intents/:id/confirm`, `GET /api/v1/pay/settlements`, `POST /api/v1/pay/refunds`, `GET /api/v1/pay/node-status`, `GET /api/v1/pay/config/currencies`.
  - Fiat On-Ramp: `GET /api/v1/onramp/quote`, `GET/POST /api/v1/onramp/orders`, `GET /api/v1/onramp/orders/:id`, `GET /api/v1/onramp/orders/:id/sepa`, `GET /api/v1/onramp/reconciliation`, `POST /api/v1/onramp/reconciliation/camt053`, `GET/PUT/DELETE /api/v1/onramp/admin/fees`, `POST /api/v1/onramp/admin/sepa/settle`, `POST /api/v1/webhooks/stripe`, `POST /api/v1/webhooks/sepa`.
- **Owned Events**: `com.oenexa.pay.intent.created.v1`, `com.oenexa.pay.settled.v1`, `com.oenexa.pay.refunded.v1`, `com.oenexa.pay.onramp.*`.
- **Database Boundary**: Isolated `oenexa_pay_db` (PostgreSQL). Zero shared databases.

## 2. Tri-Rail Routing & `oenexa-node` L1 Integration
1. **ONXC_NATIVE**: Direct sovereign Layer-1 blockchain settlement verified atomically via `oenexa-node` JSON-RPC (`onxc_verifyPayment`, `onxc_getAddressTransactions`, `onxc_getBalance`, `onxc_sendRawTransaction`, `onxc_getTransactionReceipt`).
2. **SEPA_INSTANT**: Real-time European EUR payments via ISO 20022 `pain.001` / `camt.053` and EPC069-12 QR codes.
3. **CARD**: PCI SAQ-A Stripe Checkout & PaymentIntents with HMAC-SHA256 replay-guarded webhook verification.

## 3. Running & Testing
```bash
npm install
npm run typecheck
npm test
npm run build
```

## Documentation
- [Architecture & Operations Baseline](docs/ARCHITECTURE.md)
- [OpenAPI 3.1 Specification](api/v1/openapi.json)
