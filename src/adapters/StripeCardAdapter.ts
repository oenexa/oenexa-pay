import crypto from 'node:crypto';

export class StripeWebhookVerificationError extends Error {
  public readonly statusCode = 400;
  public readonly code = 'INVALID_WEBHOOK_SIGNATURE';

  constructor(message: string) {
    super(message);
    this.name = 'StripeWebhookVerificationError';
  }
}

export interface StripePaymentIntentRequest {
  amountMinor: bigint;
  currency: string;
  orderId: string;
  userId: string;
  idempotencyKey: string;
}

export interface StripePaymentIntentResponse {
  providerRef: string;
  clientSecret?: string;
  checkoutUrl?: string;
  status: string;
}

export interface StripeCheckoutSessionRequest {
  amountMinor: bigint;
  currency: string;
  orderId: string;
  userId: string;
  onxcDisplayAmount: string;
  successUrl: string;
  cancelUrl: string;
  idempotencyKey: string;
}

export interface StripeWebhookEvent {
  id: string;
  type: string;
  data: {
    object: {
      id: string;
      amount?: number;
      amount_received?: number;
      amount_total?: number;
      currency?: string;
      client_reference_id?: string;
      metadata?: Record<string, string>;
      status?: string;
    };
  };
}

export interface CardProcessorAdapter {
  createPaymentIntent(req: StripePaymentIntentRequest): Promise<StripePaymentIntentResponse>;
  createCheckoutSession?(req: StripeCheckoutSessionRequest): Promise<StripePaymentIntentResponse>;
  verifyWebhookEvent(rawBody: string, signatureHeader: string | undefined): StripeWebhookEvent;
}

/**
 * Generates a Stripe-compatible `t=...,v1=...` webhook signature header (HMAC-SHA256).
 */
export function buildStripeSignatureHeader(
  rawBody: string,
  webhookSecret: string,
  timestampSec = Math.floor(Date.now() / 1000)
): string {
  const signedPayload = `${timestampSec}.${rawBody}`;
  const sig = crypto.createHmac('sha256', webhookSecret).update(signedPayload, 'utf8').digest('hex');
  return `t=${timestampSec},v1=${sig}`;
}

/**
 * Verifies Stripe's `stripe-signature` header using constant-time comparison and replay-window enforcement.
 */
export function verifyStripeWebhookSignature(
  rawBody: string,
  signatureHeader: string | undefined,
  webhookSecret: string,
  toleranceSec = 300,
  nowSec = Math.floor(Date.now() / 1000)
): void {
  if (!webhookSecret || webhookSecret.trim() === '') {
    throw new StripeWebhookVerificationError('Stripe webhook secret is not configured.');
  }
  if (!signatureHeader || signatureHeader.trim() === '') {
    throw new StripeWebhookVerificationError('Missing stripe-signature header.');
  }

  let timestamp: number | null = null;
  const v1Signatures: string[] = [];

  for (const part of signatureHeader.split(',')) {
    const [k, v] = part.split('=').map((s) => s.trim());
    if (k === 't' && v && /^\d+$/.test(v)) {
      timestamp = Number.parseInt(v, 10);
    } else if (k === 'v1' && v && /^[0-9a-fA-F]{64}$/.test(v)) {
      v1Signatures.push(v.toLowerCase());
    }
  }

  if (timestamp === null || v1Signatures.length === 0) {
    throw new StripeWebhookVerificationError('Malformed stripe-signature header.');
  }

  if (Math.abs(nowSec - timestamp) > toleranceSec) {
    throw new StripeWebhookVerificationError(
      `Stripe webhook timestamp outside allowed ${toleranceSec}s replay tolerance.`
    );
  }

  const expectedHex = crypto
    .createHmac('sha256', webhookSecret)
    .update(`${timestamp}.${rawBody}`, 'utf8')
    .digest('hex');
  const expectedBuf = Buffer.from(expectedHex, 'hex');

  const matched = v1Signatures.some((candidate) => {
    const candidateBuf = Buffer.from(candidate, 'hex');
    return candidateBuf.length === expectedBuf.length && crypto.timingSafeEqual(candidateBuf, expectedBuf);
  });

  if (!matched) {
    throw new StripeWebhookVerificationError('Stripe webhook signature verification failed.');
  }
}

export class StripeCardAdapter implements CardProcessorAdapter {
  private readonly secretKey: string;
  private readonly webhookSecret: string;
  private readonly apiBaseUrl: string;
  private readonly toleranceSec: number;

  constructor(config?: {
    secretKey?: string;
    webhookSecret?: string;
    apiBaseUrl?: string;
    toleranceSec?: number;
  }) {
    this.secretKey = (config?.secretKey ?? process.env.STRIPE_SECRET_KEY ?? '').trim();
    this.webhookSecret = (config?.webhookSecret ?? process.env.STRIPE_WEBHOOK_SECRET ?? '').trim();
    this.apiBaseUrl = (config?.apiBaseUrl ?? 'https://api.stripe.com/v1').replace(/\/+$/, '');
    this.toleranceSec = config?.toleranceSec ?? 300;
  }

  public async createPaymentIntent(req: StripePaymentIntentRequest): Promise<StripePaymentIntentResponse> {
    if (!this.secretKey) {
      throw new Error('STRIPE_SECRET_KEY is not configured; card on-ramp is fail-closed.');
    }

    const body = new URLSearchParams({
      amount: req.amountMinor.toString(),
      currency: req.currency.toLowerCase(),
      'automatic_payment_methods[enabled]': 'true',
      'payment_method_options[card][request_three_d_secure]': 'automatic',
      'metadata[oenexa_order_id]': req.orderId,
      'metadata[oenexa_user_id]': req.userId,
    });

    const response = await fetch(`${this.apiBaseUrl}/payment_intents`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.secretKey}`,
        'Content-Type': 'application/x-www-form-urlencoded',
        'Idempotency-Key': req.idempotencyKey,
      },
      body: body.toString(),
    });

    const json = (await response.json()) as any;
    if (!response.ok || !json?.id || !json?.client_secret) {
      const msg = json?.error?.message || `Stripe API error (${response.status})`;
      throw new Error(`Stripe PaymentIntent creation failed: ${msg}`);
    }

    return {
      providerRef: String(json.id),
      clientSecret: String(json.client_secret),
      status: String(json.status ?? 'requires_payment_method'),
    };
  }

  /**
   * Creates a PCI SAQ-A hosted Stripe Checkout Session for buying ONXC by Card.
   */
  public async createCheckoutSession(
    req: StripeCheckoutSessionRequest
  ): Promise<StripePaymentIntentResponse> {
    if (!this.secretKey) {
      throw new Error('STRIPE_SECRET_KEY is not configured; card checkout is fail-closed.');
    }

    const body = new URLSearchParams({
      mode: 'payment',
      'payment_method_types[0]': 'card',
      'line_items[0][price_data][currency]': req.currency.toLowerCase(),
      'line_items[0][price_data][unit_amount]': req.amountMinor.toString(),
      'line_items[0][price_data][product_data][name]': `ONXC Purchase (${req.onxcDisplayAmount} ONXC)`,
      'line_items[0][quantity]': '1',
      client_reference_id: req.orderId,
      success_url: req.successUrl,
      cancel_url: req.cancelUrl,
      'metadata[oenexa_order_id]': req.orderId,
      'metadata[oenexa_user_id]': req.userId,
    });

    const response = await fetch(`${this.apiBaseUrl}/checkout/sessions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.secretKey}`,
        'Content-Type': 'application/x-www-form-urlencoded',
        'Idempotency-Key': `cs_${req.idempotencyKey}`,
      },
      body: body.toString(),
    });

    const json = (await response.json()) as any;
    if (!response.ok || !json?.id || !json?.url) {
      const msg = json?.error?.message || `Stripe Checkout API error (${response.status})`;
      throw new Error(`Stripe Checkout Session creation failed: ${msg}`);
    }

    return {
      providerRef: String(json.id),
      checkoutUrl: String(json.url),
      status: String(json.status ?? 'open'),
    };
  }

  public verifyWebhookEvent(rawBody: string, signatureHeader: string | undefined): StripeWebhookEvent {
    verifyStripeWebhookSignature(rawBody, signatureHeader, this.webhookSecret, this.toleranceSec);
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      throw new StripeWebhookVerificationError('Malformed JSON in Stripe webhook body.');
    }

    const ev = parsed as Partial<StripeWebhookEvent>;
    if (!ev || typeof ev.id !== 'string' || typeof ev.type !== 'string' || !ev.data?.object?.id) {
      throw new StripeWebhookVerificationError('Stripe webhook payload missing required event fields.');
    }

    return ev as StripeWebhookEvent;
  }
}
