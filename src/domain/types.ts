export type PaymentRail = 'ONXC_NATIVE' | 'SEPA_INSTANT' | 'CARD';

export type PaymentStatus = 'PENDING' | 'AUTHORIZED' | 'SETTLED' | 'REFUNDED' | 'PARTIALLY_REFUNDED' | 'FAILED';

export interface PaymentIntent {
  id: string;
  merchantId: string;
  amount: string;
  currency: string;
  rail: PaymentRail;
  status: PaymentStatus;
  idempotencyKey: string;
  payoutAddress?: string;
  sepaIban?: string;
  metadata?: Record<string, string>;
  createdAt: string;
  settledAt?: string;
  refundedAmount?: string;
  refundedAt?: string;
}

export interface Merchant {
  id: string;
  name: string;
  payoutAddress: string;
  sepaIban?: string;
  activeRails: PaymentRail[];
}

export interface SettlementRecord {
  id: string;
  intentId: string;
  merchantId: string;
  rail: PaymentRail;
  grossAmount: string;
  feeAmount: string;
  netAmount: string;
  currency: string;
  txReference: string;
  blockHeight?: number;
  confirmations?: number;
  verifiedOnChain?: boolean;
  ledgerJournalId?: string;
  settledAt: string;
}

export interface OnChainPaymentInstructions {
  intentId: string;
  rail: 'ONXC_NATIVE';
  currency: string;
  amount: string;
  amountNanoOnxc: string;
  recipientAddress: string;
  memoUtf8: string;
  paymentUri: string;
}

export interface RefundRecord {
  id: string;
  intentId: string;
  merchantId: string;
  amount: string;
  currency: string;
  reason: string;
  rail: PaymentRail;
  txReference: string;
  refundedAt: string;
}
