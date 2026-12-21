import crypto from 'node:crypto';

export interface TreasuryDeliveryRequest {
  orderId: string;
  destinationAddress: string;
  amountNanoOnxc: bigint;
}

export interface TreasuryDeliveryResult {
  deliveryId: string;
  orderId: string;
  destinationAddress: string;
  amountNanoOnxc: bigint;
  txHash: string;
  blockHeight: number;
  explorerUrl: string;
  status: 'CONFIRMED';
  confirmedAt: string;
}

/**
 * Vault / HSM ML-DSA-65 Signer boundary.
 * Private keys never enter oenexa-pay application memory.
 */
export interface TreasurySigner {
  getTreasuryAddress(): string;
  signTransfer(params: {
    to: string;
    amountNanoOnxc: bigint;
    nonce: number;
  }): Promise<string>; // returns 0x-prefixed signed raw tx hex
}

export interface OnxPaymentVerificationRequest {
  txHash: string;
  expectedTo: string;
  minAmountNano: bigint;
  expectedMemoUtf8?: string;
  expectedMemoHex?: string;
  minConfirmations?: number;
}

export interface OnxPaymentVerificationResult {
  verified: boolean;
  finalized: boolean;
  status: string;
  reason?: string;
  txHash: string;
  from?: string;
  to?: string;
  amountNanoOnxc?: bigint;
  blockHeight?: number;
  blockHash?: string;
  confirmations: number;
  memoHex?: string;
  memoUtf8?: string;
  timestamp?: number;
}

export interface OnxAddressTxSummary {
  hash: string;
  direction: 'INBOUND' | 'OUTBOUND' | 'SELF';
  status: string;
  from: string;
  to: string;
  amountNanoOnxc: bigint;
  blockHeight: number;
  confirmations: number;
  timestamp: number;
  memoUtf8?: string;
}

export interface OnxChainInfoSummary {
  chainId: number;
  height: number;
  tipHash: string;
  peerCount: number;
  mempoolLen: number;
  baseFee: number;
  ticker: string;
  version: string;
}

export interface OnxNodeRpcAdapter {
  getTransactionCount(address: string): Promise<number>;
  getBalanceNano(address: string): Promise<bigint>;
  sendRawTransaction(rawTxHex: string): Promise<string>;
  getTransactionReceipt(txHash: string): Promise<{ status: string; blockNumber: number } | null>;
  verifyPayment?(req: OnxPaymentVerificationRequest): Promise<OnxPaymentVerificationResult>;
  getAddressTransactions?(address: string, limit?: number): Promise<OnxAddressTxSummary[]>;
  getChainInfo?(): Promise<OnxChainInfoSummary>;
}

/**
 * JSON-RPC 2.0 client targeting oenexa-node (:8545 or internal Docker DNS).
 */
export class HttpOnxNodeRpcAdapter implements OnxNodeRpcAdapter {
  private readonly rpcUrl: string;
  private readonly authToken: string;
  private rpcId = 0;

  constructor(
    rpcUrl = process.env.ONX_NODE_RPC_URL || 'http://oenexa-node:8545',
    authToken = process.env.ONX_NODE_RPC_TOKEN || ''
  ) {
    this.rpcUrl = rpcUrl;
    this.authToken = authToken.trim();
  }

  public getRpcUrl(): string {
    return this.rpcUrl;
  }

  private async call<T>(method: string, params: unknown[]): Promise<T> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.authToken) {
      headers.Authorization = `Bearer ${this.authToken}`;
    }
    const res = await fetch(this.rpcUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', method, params, id: ++this.rpcId }),
    });
    if (!res.ok) {
      throw new Error(`oenexa-node RPC HTTP ${res.status}`);
    }
    const json = (await res.json()) as { result?: T; error?: { message: string } };
    if (json.error) {
      throw new Error(`oenexa-node RPC error: ${json.error.message}`);
    }
    return json.result as T;
  }

  public async getTransactionCount(address: string): Promise<number> {
    const res = await this.call<any>('onxc_getTransactionCount', [address]);
    if (typeof res === 'object' && res !== null && res.nonce !== undefined) {
      return Number(res.nonce);
    }
    return Number(res ?? 0);
  }

  public async getBalanceNano(address: string): Promise<bigint> {
    const res = await this.call<any>('onxc_getBalance', [address]);
    const raw = typeof res === 'object' && res !== null ? (res.balance_nano_onxc ?? res.balance ?? '0') : res;
    return BigInt(String(raw));
  }

  public async sendRawTransaction(rawTxHex: string): Promise<string> {
    const res = await this.call<any>('onxc_sendRawTransaction', [rawTxHex]);
    return typeof res === 'object' && res !== null && typeof res.tx_hash === 'string'
      ? res.tx_hash
      : String(res);
  }

  public async getTransactionReceipt(
    txHash: string
  ): Promise<{ status: string; blockNumber: number } | null> {
    const res = await this.call<any>('onxc_getTransactionReceipt', [txHash]);
    if (!res) return null;
    const blockNum =
      typeof res.blockNumber === 'string' && res.blockNumber.startsWith('0x')
        ? Number.parseInt(res.blockNumber, 16)
        : Number(res.blockNumber ?? 0);
    return { status: String(res.status ?? '0x0'), blockNumber: blockNum };
  }

  public async verifyPayment(req: OnxPaymentVerificationRequest): Promise<OnxPaymentVerificationResult> {
    const payload: Record<string, unknown> = {
      tx_hash: req.txHash,
      expected_to: req.expectedTo,
      min_amount_nano: req.minAmountNano.toString(),
      min_confirmations: req.minConfirmations ?? 1,
    };
    if (req.expectedMemoUtf8) payload.expected_memo_utf8 = req.expectedMemoUtf8;
    if (req.expectedMemoHex) payload.expected_memo_hex = req.expectedMemoHex;

    const res = await this.call<any>('onxc_verifyPayment', [payload]);
    return {
      verified: Boolean(res?.verified),
      finalized: Boolean(res?.finalized),
      status: String(res?.status ?? 'UNKNOWN'),
      ...(res?.reason ? { reason: String(res.reason) } : {}),
      txHash: String(res?.tx_hash ?? req.txHash),
      ...(res?.from ? { from: String(res.from) } : {}),
      ...(res?.to ? { to: String(res.to) } : {}),
      ...(res?.amount_nano_onxc !== undefined ? { amountNanoOnxc: BigInt(String(res.amount_nano_onxc)) } : {}),
      ...(res?.block_height !== undefined ? { blockHeight: Number(res.block_height) } : {}),
      ...(res?.block_hash ? { blockHash: String(res.block_hash) } : {}),
      confirmations: Number(res?.confirmations ?? 0),
      ...(res?.memo_hex ? { memoHex: String(res.memo_hex) } : {}),
      ...(res?.memo_utf8 ? { memoUtf8: String(res.memo_utf8) } : {}),
      ...(res?.timestamp !== undefined ? { timestamp: Number(res.timestamp) } : {}),
    };
  }

  public async getAddressTransactions(address: string, limit = 25): Promise<OnxAddressTxSummary[]> {
    const res = await this.call<any[]>('onxc_getAddressTransactions', [address, limit]);
    if (!Array.isArray(res)) return [];
    return res.map((item) => ({
      hash: String(item.hash ?? ''),
      direction: (item.direction === 'OUTBOUND' || item.direction === 'SELF' ? item.direction : 'INBOUND'),
      status: String(item.status ?? 'CONFIRMED'),
      from: String(item.from ?? ''),
      to: String(item.to ?? ''),
      amountNanoOnxc: BigInt(String(item.amount_nano_onxc ?? '0')),
      blockHeight: Number(item.block_height ?? 0),
      confirmations: Number(item.confirmations ?? 0),
      timestamp: Number(item.timestamp ?? 0),
      ...(item.memo_utf8 ? { memoUtf8: String(item.memo_utf8) } : {}),
    }));
  }

  public async getChainInfo(): Promise<OnxChainInfoSummary> {
    const res = await this.call<any>('onxc_chainInfo', []);
    return {
      chainId: Number(res?.chain_id ?? 1),
      height: Number(res?.height ?? 0),
      tipHash: String(res?.tip_hash ?? ''),
      peerCount: Number(res?.peer_count ?? 0),
      mempoolLen: Number(res?.mempool_len ?? 0),
      baseFee: Number(res?.base_fee ?? 0),
      ticker: String(res?.ticker ?? 'ONXC'),
      version: String(res?.version ?? 'unknown'),
    };
  }
}

export class TreasuryDeliveryWorker {
  private readonly signer: TreasurySigner;
  private readonly rpc: OnxNodeRpcAdapter;
  private readonly explorerBaseUrl: string;
  private readonly deliveriesByOrder = new Map<string, TreasuryDeliveryResult>();
  private readonly receiptPollAttempts: number;
  private readonly receiptPollIntervalMs: number;
  private autoDeliveryEnabled: boolean;
  private nonceQueue: Promise<void> = Promise.resolve();

  constructor(params: {
    signer: TreasurySigner;
    rpc: OnxNodeRpcAdapter;
    explorerBaseUrl?: string;
    autoDeliveryEnabled?: boolean;
    receiptPollAttempts?: number;
    receiptPollIntervalMs?: number;
  }) {
    this.signer = params.signer;
    this.rpc = params.rpc;
    this.explorerBaseUrl = (params.explorerBaseUrl ?? 'https://oenexa.com').replace(/\/+$/, '');
    this.autoDeliveryEnabled =
      params.autoDeliveryEnabled ?? process.env.TREASURY_AUTODELIVERY_ENABLED !== 'false';
    this.receiptPollAttempts = Math.max(1, params.receiptPollAttempts ?? 5);
    this.receiptPollIntervalMs = Math.max(0, params.receiptPollIntervalMs ?? 250);
  }

  public setAutoDeliveryEnabled(enabled: boolean): void {
    this.autoDeliveryEnabled = enabled;
  }

  private withNonceLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.nonceQueue.then(fn, fn);
    this.nonceQueue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  private async pollReceipt(txHash: string): Promise<{ status: string; blockNumber: number } | null> {
    for (let attempt = 0; attempt < this.receiptPollAttempts; attempt++) {
      const receipt = await this.rpc.getTransactionReceipt(txHash);
      if (receipt) return receipt;
      if (attempt < this.receiptPollAttempts - 1 && this.receiptPollIntervalMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, this.receiptPollIntervalMs));
      }
    }
    return null;
  }

  public async deliverOnxc(req: TreasuryDeliveryRequest): Promise<TreasuryDeliveryResult> {
    // Idempotent return if already delivered
    const existing = this.deliveriesByOrder.get(req.orderId);
    if (existing) {
      return existing;
    }

    if (!this.autoDeliveryEnabled) {
      throw new Error('TREASURY_AUTODELIVERY_DISABLED: Automatic ONXC treasury payout is paused (kill-switch active).');
    }

    if (req.amountNanoOnxc <= 0n) {
      throw new Error('Treasury delivery amount must be > 0 nano-ONXC.');
    }

    // Serialize nonce read + sign + broadcast to prevent concurrent nonce collisions
    const txHash = await this.withNonceLock(async () => {
      const treasuryAddress = this.signer.getTreasuryAddress();
      const balance = await this.rpc.getBalanceNano(treasuryAddress);
      if (balance < req.amountNanoOnxc) {
        throw new Error(
          `INSUFFICIENT_TREASURY_BALANCE: hot treasury has ${balance.toString()} nano-ONXC, required ${req.amountNanoOnxc.toString()}.`
        );
      }

      const nonce = await this.rpc.getTransactionCount(treasuryAddress);
      const rawTxHex = await this.signer.signTransfer({
        to: req.destinationAddress,
        amountNanoOnxc: req.amountNanoOnxc,
        nonce,
      });

      return this.rpc.sendRawTransaction(rawTxHex);
    });

    const receipt = await this.pollReceipt(txHash);
    if (!receipt || (receipt.status !== '0x1' && receipt.status !== '1' && receipt.status !== 'SUCCESS')) {
      throw new Error(`ONXC treasury transaction '${txHash}' was not confirmed as successful.`);
    }

    const result: TreasuryDeliveryResult = {
      deliveryId: crypto.randomUUID(),
      orderId: req.orderId,
      destinationAddress: req.destinationAddress,
      amountNanoOnxc: req.amountNanoOnxc,
      txHash,
      blockHeight: receipt.blockNumber,
      explorerUrl: `${this.explorerBaseUrl}/tx/${txHash}`,
      status: 'CONFIRMED',
      confirmedAt: new Date().toISOString(),
    };

    this.deliveriesByOrder.set(req.orderId, result);
    return result;
  }

  public getDeliveryByOrder(orderId: string): TreasuryDeliveryResult | undefined {
    return this.deliveriesByOrder.get(orderId);
  }
}
