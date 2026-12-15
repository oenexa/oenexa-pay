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
