import crypto from 'node:crypto';
import { Iso20022MessageService, type BankStatementReport } from '../service/Iso20022MessageService.js';
import { isValidIban } from '../validation/paymentValidator.js';

export interface SepaDepositInstructions {
  creditorName: string;
  creditorIban: string;
  creditorBic: string;
  reference: string;
  currency: 'EUR';
  expectedAmountMinor: bigint;
  expectedAmountFormatted: string;
  epcQrPayload: string;
}

export interface InboundSepaTransfer {
  providerEventId: string;
  reference: string;
  amountMinor: bigint;
  currency: string;
  debtorName: string;
  debtorIban: string;
  debtorBic: string;
}

export interface SepaReconciliationDecision {
  matched: boolean;
  reason?: string;
  returnPain001Xml?: string;
}

export class SepaWebhookVerificationError extends Error {
  public readonly statusCode = 400;
  public readonly code = 'INVALID_SEPA_WEBHOOK_SIGNATURE';

  constructor(message: string) {
    super(message);
    this.name = 'SepaWebhookVerificationError';
  }
}

export function buildSepaSignatureHeader(rawBody: string, secret: string): string {
  return crypto.createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex');
}

export function verifySepaWebhookSignature(
  rawBody: string,
  signatureHeader: string | undefined,
  secret: string
): void {
  if (!secret || secret.trim() === '') {
    throw new SepaWebhookVerificationError('SEPA_WEBHOOK_SECRET is not configured; inbound SEPA webhooks are fail-closed.');
  }
  if (!signatureHeader || !/^[0-9a-fA-F]{64}$/.test(signatureHeader.trim())) {
    throw new SepaWebhookVerificationError('Missing or malformed x-sepa-signature header.');
  }
  const expected = crypto.createHmac('sha256', secret).update(rawBody, 'utf8').digest();
  const actual = Buffer.from(signatureHeader.trim().toLowerCase(), 'hex');
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) {
    throw new SepaWebhookVerificationError('SEPA webhook HMAC-SHA256 signature verification failed.');
  }
}

export class SepaInstantService {
  private readonly iso20022 = new Iso20022MessageService();
  private readonly creditorName: string;
  private readonly creditorIban: string;
  private readonly creditorBic: string;

  constructor(config?: { creditorName?: string; creditorIban?: string; creditorBic?: string }) {
    this.creditorName = config?.creditorName ?? process.env.SEPA_CREDITOR_NAME ?? 'OENEXA CLEARING INSTITUTION';
    this.creditorIban = (config?.creditorIban ?? process.env.SEPA_CREDITOR_IBAN ?? 'DE89370400440532013000')
      .replace(/\s+/g, '')
      .toUpperCase();
    this.creditorBic = (config?.creditorBic ?? process.env.SEPA_CREDITOR_BIC ?? 'COBADEFFXXX').trim().toUpperCase();
  }

  /**
   * Generates a unique, checksummed SEPA remittance reference: ONX-<8HEX>-<4CRC>.
   */
  public generateReference(orderId: string): string {
    const shortId = orderId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 8).toUpperCase().padEnd(8, '0');
    const crc = crypto.createHash('sha256').update(`ONX-SEPA:${shortId}`).digest('hex').slice(0, 4).toUpperCase();
    return `ONX-${shortId}-${crc}`;
  }

  public verifyReferenceChecksum(reference: string): boolean {
    const match = /^ONX-([A-Z0-9]{8})-([A-F0-9]{4})$/.exec(reference.trim().toUpperCase());
    if (!match) return false;
    const expectedCrc = crypto
      .createHash('sha256')
      .update(`ONX-SEPA:${match[1]}`)
      .digest('hex')
      .slice(0, 4)
      .toUpperCase();
    return match[2] === expectedCrc;
  }

  /**
   * Builds an official EPC069-12 v002 SEPA Credit Transfer QR payload
   * compatible with European banking apps for 1-tap scan-and-pay.
   */
  public buildEpcQrPayload(params: {
    creditorName: string;
    creditorIban: string;
    creditorBic: string;
    expectedAmountMinor: bigint;
    reference: string;
  }): string {
    const whole = params.expectedAmountMinor / 100n;
    const cents = (params.expectedAmountMinor % 100n).toString().padStart(2, '0');
    const amountLine = `EUR${whole.toString()}.${cents}`;
    return [
      'BCD',
      '002',
      '1',
      'SCT',
      params.creditorBic.trim().toUpperCase(),
      params.creditorName.trim().slice(0, 70),
      params.creditorIban.replace(/\s+/g, '').toUpperCase(),
      amountLine,
      '',
      '',
      params.reference.trim().toUpperCase().slice(0, 140),
    ].join('\n');
  }

  public buildDepositInstructions(orderId: string, expectedAmountMinor: bigint): SepaDepositInstructions {
    const reference = this.generateReference(orderId);
    const whole = expectedAmountMinor / 100n;
    const cents = (expectedAmountMinor % 100n).toString().padStart(2, '0');
    const expectedAmountFormatted = `${whole.toString()}.${cents}`;
    const epcQrPayload = this.buildEpcQrPayload({
      creditorName: this.creditorName,
      creditorIban: this.creditorIban,
      creditorBic: this.creditorBic,
      expectedAmountMinor,
      reference,
    });
    return {
      creditorName: this.creditorName,
      creditorIban: this.creditorIban,
      creditorBic: this.creditorBic,
      reference,
      currency: 'EUR',
      expectedAmountMinor,
      expectedAmountFormatted,
      epcQrPayload,
    };
  }

  /**
   * Fail-closed inbound SEPA verification: requires exact reference, EUR currency,
   * valid Mod-97 debtor IBAN, and exact minor-unit amount parity.
   */
  public verifyInboundTransfer(
    inbound: InboundSepaTransfer,
    expectedReference: string,
    expectedAmountMinor: bigint
  ): SepaReconciliationDecision {
    if (!isValidIban(inbound.debtorIban)) {
      return { matched: false, reason: 'Invalid debtor IBAN checksum (Mod-97 failed).' };
    }

    if (inbound.currency.toUpperCase() !== 'EUR') {
      return { matched: false, reason: `Unsupported SEPA Instant currency '${inbound.currency}'; EUR required.` };
    }

    if (inbound.reference.trim().toUpperCase() !== expectedReference.trim().toUpperCase()) {
      return { matched: false, reason: 'SEPA payment reference mismatch.' };
    }

    if (inbound.amountMinor !== expectedAmountMinor) {
      const returnXml = this.iso20022.generatePain001({
        endToEndId: `RET-${inbound.providerEventId.slice(0, 24)}`,
        debtorName: this.creditorName,
        debtorIban: this.creditorIban,
        debtorBic: this.creditorBic,
        creditorName: inbound.debtorName,
        creditorIban: inbound.debtorIban,
        creditorBic: inbound.debtorBic,
        amount: Number(inbound.amountMinor) / 100,
        currency: 'EUR',
        remittanceInfo: `AUTO-RETURN AMOUNT MISMATCH ${inbound.reference}`,
      });

      return {
        matched: false,
        reason: `Amount mismatch: received ${inbound.amountMinor} minor units, expected ${expectedAmountMinor}.`,
        returnPain001Xml: returnXml,
      };
    }

    return { matched: true };
  }

  public reconcileBankStatement(camt053Xml: string): BankStatementReport {
    return this.iso20022.parseCamt053(camt053Xml);
  }
}
