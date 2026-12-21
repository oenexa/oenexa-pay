# Architecture Specification: oenexa-pay

> **Domain:** Fintech/Payments  
> **Status:** APPROVED & ACTIVE  
> **Classification:** Enterprise Architecture Baseline  

## 1. Domain Purpose & Responsibilities
Sovereign tri-rail payment gateway orchestrating Crypto, Card/Stripe, and Bank/SEPA-SWIFT payments

## 2. Architectural Boundaries & Invariants
- **Single Responsibility:** oenexa-pay manages exclusively its bounded context.
- **Data Sovereignty:** Exclusively owns its datastore (db_oenexa_pay). Zero cross-service database access.
- **Inter-service Communication:** Strictly via REST/gRPC synchronous APIs or CloudEvents asynchronous message bus.
- **Secret Management:** Dynamically fetched via Vault; zero static credentials.

## 3. Component Architecture & Data Flow
```mermaid
flowchart LR
    Client["Client / API Gateway"] -->|"REST / gRPC"| Service["oenexa-pay"]
    Service -->|"Read/Write"| DB[("Private Datastore")]
    Service -->|"CloudEvents"| Kafka["Kafka / NATS Event Bus"]
```

## Operations, Security & Contributing Baseline

- **Health & Metrics:** `GET /api/health/live`, `GET /api/health/ready`, `GET /metrics` (SLOs: 99.99% uptime, P95 < 50ms, <= 0.01% 5xx).
- **Deployment:** Declarative GitOps reconciliation via ArgoCD (`deploy/base/` and overlays) with signed images and health verification.
- **Security:** mTLS internal transport, TLS 1.3 + AES-256-GCM at rest, dynamic Vault secrets, and confidential reporting to `security@oenexa.com`.
- **Workflow:** Branch as `feat/<ticket>-<slug>` or `fix/<ticket>-<slug>` with Conventional Commits; run repository test suites and PR checks before merge.
