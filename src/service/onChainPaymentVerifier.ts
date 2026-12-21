import type { OnChainPaymentInstructions, PaymentIntent } from '../domain/types.js';
import { PaymentValidationError } from '../validation/paymentValidator.js';
import { parseScaledDecimal } from '../ledger/exactDecimal.js';
import type { OnxNodeRpcAdapter, OnxPaymentVerificationResult } from '../treasury/TreasuryDeliveryWorker.js';

const TX_HASH_REGEX = /^0x[0-9a-fA-F]{64}$/;

export class OnChainVerificationError extends Error {
  public readonly statusCode = 422;
  public readonly code: string;
  public readonly verification?: OnxPaymentVerificationResult;

  constructor(code: string, message: string, verification?: OnxPaymentVerificationResult) {
    super(message);
    this.name = 'OnChainVerificationError';
    this.code = code;
    this.verification = verification;
  }
}

export function resolveMerchantSettlementAddress(intent: PaymentIntent): string {
  return (
    intent.payoutAddress ||
    process.env.ONX_MERCHANT_SETTLEMENT_ADDRESS ||
    process.env.ONX_TREASURY_ADDRESS ||
    ''
  );
}

export function buildOnChainPaymentInstructions(intent: PaymentIntent): OnChainPaymentInstructions {
  if (intent.rail !== 'ONXC_NATIVE') {
    throw new PaymentValidationError([
      { field: 'rail', code: 'INVALID_RAIL', message: 'On-chain instructions apply only to ONXC_NATIVE intents.' },
    ]);
  }
  const recipientAddress = resolveMerchantSettlementAddress(intent);
  if (!recipientAddress) {
    throw new PaymentValidationError([
      {
        field: 'payoutAddress',
        code: 'MISSING_PAYOUT_ADDRESS',
        message: 'Intent has no payoutAddress and no default merchant settlement address is configured.',
      },
    ]);
  }
  const amountNanoOnxc = parseScaledDecimal(intent.amount, 9).toString();
  return {
    intentId: intent.id,
    rail: 'ONXC_NATIVE',
    currency: intent.currency,
    amount: intent.amount,
    amountNanoOnxc,
    recipientAddress,
    memoUtf8: intent.id,
    paymentUri: `onxc:${recipientAddress}?amount=${intent.amount}&memo=${encodeURIComponent(intent.id)}`,
  };
}

export async function verifyOnChainIntentPayment(
  intent: PaymentIntent,
  params: { txHash: string; minConfirmations?: number; requireMemo?: boolean },
  rpc: OnxNodeRpcAdapter
): Promise<OnxPaymentVerificationResult> {
  const txHash = typeof params.txHash === 'string' ? params.txHash.trim() : '';
  if (!TX_HASH_REGEX.test(txHash)) {
    throw new PaymentValidationError([
      { field: 'txHash', code: 'INVALID_TX_HASH', message: 'txHash must be a valid 0x-prefixed 32-byte hex hash.' },
    ]);
  }
  if (intent.rail !== 'ONXC_NATIVE') {
    throw new PaymentValidationError([
      { field: 'rail', code: 'INVALID_RAIL', message: 'On-chain verification applies only to ONXC_NATIVE intents.' },
    ]);
  }
  if (intent.status === 'SETTLED') {
    throw new Error(`Payment intent '${intent.id}' is already settled.`);
  }
  if (intent.status === 'REFUNDED') {
    throw new Error(`Payment intent '${intent.id}' cannot be settled because it has been refunded.`);
  }
  if (typeof rpc.verifyPayment !== 'function') {
    throw new OnChainVerificationError(
      'RPC_VERIFY_UNSUPPORTED',
      'Configured oenexa-node RPC adapter does not implement onxc_verifyPayment.'
    );
  }

  const expectedTo = resolveMerchantSettlementAddress(intent);
  if (!expectedTo) {
    throw new PaymentValidationError([
      {
        field: 'payoutAddress',
        code: 'MISSING_PAYOUT_ADDRESS',
        message: 'Intent requires payoutAddress to verify on-chain ONXC settlement.',
      },
    ]);
  }

  const minAmountNano = parseScaledDecimal(intent.amount, 9);
  const shouldVerifyMemo = params.requireMemo ?? intent.metadata?.requireMemo === 'true';
  const verification = await rpc.verifyPayment({
    txHash,
    expectedTo,
    minAmountNano,
    ...(shouldVerifyMemo ? { expectedMemoUtf8: intent.id } : {}),
    minConfirmations: params.minConfirmations ?? 1,
  });

  if (!verification.verified) {
    throw new OnChainVerificationError(
      verification.status || 'ONCHAIN_VERIFICATION_FAILED',
      verification.reason || `On-chain payment verification failed (${verification.status}).`,
      verification
    );
  }

  return verification;
}
